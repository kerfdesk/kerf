// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The MCP Inspector of Setup -> MCP: pick one of the desk's tools, fill its arguments from the tool's own
// JSON Schema, run it and read the answer. This file is the part that needs no page: the fields a schema
// makes (string, integer, number, boolean, enum, and an object or a list as JSON), the arguments a filled
// form makes (or what is wrong with it, field by field, before anything is sent), the JSON-RPC messages,
// and how an answer is read (the tool's data, its own error, a refusal of the server, a failed call).
// No DOM and no React in here, so it is tested on its own (tests/mcp-inspector.test.mjs).

/** The part of JSON Schema the desk's tools use (their schemas are closed: a field that is not named is refused). */
export interface JsonSchema {
  type?: string | string[];
  description?: string;
  enum?: unknown[];
  default?: unknown;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  minLength?: number;
  maxLength?: number;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean | JsonSchema;
  items?: JsonSchema;
}

/** A tool as `tools/list` describes it. */
export interface ToolSpec {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchema;
}

export type FieldKind = "text" | "integer" | "number" | "boolean" | "enum" | "json";

/** One argument of a tool, as the form shows it. */
export interface Field {
  name: string;
  kind: FieldKind;
  required: boolean;
  description: string;
  /** an enum's choices, as text */
  options: string[];
  /** the schema's own words for the bounds, for the line under the field */
  range: string;
  /** what the form starts with (the schema's default, as text) */
  initial: string;
  /** a text that is a program or a long text: a box of several lines */
  long: boolean;
  /** a JSON field: the JSON the schema asks for, an object or a list ("" when it takes any JSON) */
  jsonType: "object" | "array" | "";
  /** a JSON field: what the schema says of its shape, in words, for the line under the box ("keys: name, colors (no others) · needs v") */
  shape: string;
  /** a box of several lines and the whole row: a program, a long text, or an object that has keys of its own */
  wide: boolean;
}

/** What the form holds: the text of each field by its name. */
export type Draft = Record<string, string>;

/** What a field needs of the page, in one line: its kind, bounds and default. */
export function fieldHint(field: Field): string {
  const parts: string[] = [];
  if (field.description) parts.push(field.description);
  const meta = [field.kind === "json" ? "JSON" : field.kind === "enum" ? `one of ${field.options.join(", ")}` : field.kind, field.range, field.required ? "required" : "optional"].filter(Boolean).join(" · ");
  parts.push(meta);
  return parts.join(" - ");
}

const typeOf = (schema: JsonSchema): string => {
  const types = Array.isArray(schema.type) ? schema.type.filter((t) => t !== "null") : schema.type ? [schema.type] : [];
  return types.length === 1 ? types[0] : "";
};

function rangeText(schema: JsonSchema): string {
  const lo = schema.minimum !== undefined ? `from ${schema.minimum}` : schema.exclusiveMinimum !== undefined ? `above ${schema.exclusiveMinimum}` : "";
  const hi = schema.maximum !== undefined ? `to ${schema.maximum}` : schema.exclusiveMaximum !== undefined ? `below ${schema.exclusiveMaximum}` : "";
  const bounds = [lo, hi].filter(Boolean).join(" ");
  const dflt = schema.default !== undefined ? `default ${typeof schema.default === "string" ? schema.default : JSON.stringify(schema.default)}` : "";
  return [bounds, dflt].filter(Boolean).join(", ");
}

/** The words under a box of JSON: what the schema says the argument is, then the shape it asks for (the form cannot draw a field for each key, so it says them). */
export function jsonAbout(field: Field): string {
  return [field.description, field.shape].filter(Boolean).join(" - ");
}

/** What a schema says of the shape of an object or a list, in one line: its keys (and that there are no others), the keys it needs, what the values are. */
export function shapeText(spec: JsonSchema): string {
  const parts: string[] = [];
  const keys = Object.keys(spec.properties ?? {});
  if (keys.length > 0) parts.push(`keys: ${keys.join(", ")}${spec.additionalProperties === false ? " (no others)" : ""}`);
  else if (typeof spec.additionalProperties === "object" && spec.additionalProperties !== null) {
    const value = typeOf(spec.additionalProperties);
    if (value) parts.push(`any key, each value ${value === "integer" || value === "number" ? "a number" : `a ${value}`}`);
  }
  const needed = (spec.required ?? []).filter((key) => typeof key === "string");
  if (needed.length > 0) parts.push(`needs ${needed.join(", ")}`);
  const item = typeof spec.items === "object" && spec.items !== null ? typeOf(spec.items) : "";
  if (item && typeOf(spec) === "array") parts.push(`a list of ${item}s`);
  return parts.join(" · ");
}

/** The fields of a tool's input schema, in the order the schema names them. A kind the form has no field for (an object with keys of its own, a list, a structure with no one type) is a box of JSON. */
export function fieldsOf(schema: JsonSchema | undefined): Field[] {
  const properties = schema?.properties ?? {};
  const required = new Set(schema?.required ?? []);
  return Object.entries(properties).map(([name, spec]) => {
    const type = typeOf(spec);
    const kind: FieldKind = spec.enum && spec.enum.length > 0 ? "enum" : type === "string" ? "text" : type === "integer" ? "integer" : type === "number" ? "number" : type === "boolean" ? "boolean" : "json";
    const initial = spec.default === undefined ? "" : kind === "json" ? JSON.stringify(spec.default) : String(spec.default);
    return {
      name,
      kind,
      required: required.has(name),
      description: spec.description ?? "",
      options: kind === "enum" ? (spec.enum ?? []).map(String) : [],
      range: kind === "integer" || kind === "number" ? rangeText(spec) : kind === "text" ? [spec.minLength ? `at least ${spec.minLength} characters` : "", spec.maxLength ? `at most ${spec.maxLength}` : ""].filter(Boolean).join(", ") : spec.default !== undefined ? rangeText(spec) : "",
      initial,
      // a script is the one text of the desk's tools that is not a word: it gets a box of its own
      long: kind === "text" && (name === "source" || (spec.maxLength ?? 0) > 200),
      jsonType: kind === "json" && (type === "object" || type === "array") ? type : "",
      shape: kind === "json" ? shapeText(spec) : "",
      wide: (kind === "text" && (name === "source" || (spec.maxLength ?? 0) > 200)) || (kind === "json" && Object.keys(spec.properties ?? {}).length > 0),
    };
  });
}

/** What the form starts with: every field at its default (empty where the schema has none). */
export function initialDraft(fields: readonly Field[]): Draft {
  return Object.fromEntries(fields.map((field) => [field.name, field.initial]));
}

export interface Problem {
  field: string;
  /** says what is wrong with the argument and follows its name: "is required", "must be a whole number", "is not valid JSON: <the parser's words>" */
  message: string;
}

/** One problem as a sentence that names its argument: "theme is not valid JSON: Expected property name…". The line under the form and the line under the field say it the same way. */
export const problemSentence = (problem: Problem): string => `${problem.field} ${problem.message}`;

export type Built = { ok: true; args: Record<string, unknown> } | { ok: false; problems: Problem[] };

/** The bounds of a number against its schema field, as one sentence ("must be from 1 to 20"); null when it is within them. */
function outside(value: number, schema: JsonSchema): string | null {
  const { minimum, maximum, exclusiveMinimum, exclusiveMaximum } = schema;
  if ((minimum !== undefined && value < minimum) || (maximum !== undefined && value > maximum) || (exclusiveMinimum !== undefined && value <= exclusiveMinimum) || (exclusiveMaximum !== undefined && value >= exclusiveMaximum)) return `must be ${rangeText({ minimum, maximum, exclusiveMinimum, exclusiveMaximum }) || "within its range"}`;
  return null;
}

/**
 * The arguments the form makes: a field left empty is left out (the tool uses its default) unless it is
 * required; every other one is read by its kind. What cannot be sent is listed by field, with the reason.
 */
export function buildArguments(schema: JsonSchema | undefined, fields: readonly Field[], draft: Draft): Built {
  const args: Record<string, unknown> = {};
  const problems: Problem[] = [];
  for (const field of fields) {
    const raw = draft[field.name] ?? "";
    const spec = schema?.properties?.[field.name] ?? {};
    if (raw.trim() === "") {
      if (field.required) problems.push({ field: field.name, message: field.kind === "enum" || field.kind === "boolean" ? "choose one" : "is required" });
      continue;
    }
    if (field.kind === "text") {
      if (spec.minLength && raw.length < spec.minLength) problems.push({ field: field.name, message: `needs at least ${spec.minLength} characters` });
      else if (spec.maxLength && raw.length > spec.maxLength) problems.push({ field: field.name, message: `is longer than ${spec.maxLength} characters` });
      else args[field.name] = raw;
    } else if (field.kind === "integer" || field.kind === "number") {
      const text = raw.trim();
      const value = Number(text);
      const shape = field.kind === "integer" ? /^[+-]?\d+$/ : /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;
      if (!shape.test(text) || !Number.isFinite(value)) problems.push({ field: field.name, message: field.kind === "integer" ? "must be a whole number" : "must be a number" });
      else {
        const bad = outside(value, spec);
        if (bad) problems.push({ field: field.name, message: bad });
        else args[field.name] = value;
      }
    } else if (field.kind === "boolean") {
      if (raw === "true" || raw === "false") args[field.name] = raw === "true";
      else problems.push({ field: field.name, message: "must be true or false" });
    } else if (field.kind === "enum") {
      if (field.options.includes(raw)) args[field.name] = (spec.enum ?? []).find((option) => String(option) === raw);
      else problems.push({ field: field.name, message: `must be one of ${field.options.join(", ")}` });
    } else {
      let value: unknown;
      try {
        value = JSON.parse(raw);
      } catch (error) {
        problems.push({ field: field.name, message: `is not valid JSON: ${(error as Error).message}` });
        continue;
      }
      const want = typeOf(spec);
      if (want === "object" && (typeof value !== "object" || value === null || Array.isArray(value))) problems.push({ field: field.name, message: "must be a JSON object, like {}" });
      else if (want === "array" && !Array.isArray(value)) problems.push({ field: field.name, message: "must be a JSON list, like []" });
      else args[field.name] = value;
    }
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, args };
}

/** "coin is required" for the line under the form; the first problem and how many more. */
export function problemsLine(problems: readonly Problem[]): string {
  if (problems.length === 0) return "";
  const first = problemSentence(problems[0]);
  return problems.length === 1 ? first : `${first} (and ${problems.length - 1} more)`;
}

// the messages

export interface RpcRequest {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params?: unknown;
}

/** One JSON-RPC 2.0 request. */
export function rpcRequest(id: number, method: string, params?: unknown): RpcRequest {
  return params === undefined ? { jsonrpc: "2.0", id, method } : { jsonrpc: "2.0", id, method, params };
}

/** What the Inspector says about itself when it starts a session (it shows up in the clients list under this name). */
export const INSPECTOR_CLIENT = { name: "kerf-inspector", version: "1.0.0" };

export function initializeParams(): Record<string, unknown> {
  return { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: INSPECTOR_CLIENT };
}

/** What one POST to `/mcp` came back with: the HTTP status, the JSON body, and the `Mcp-Session-Id` the answer named (an `initialize` gets one). */
export interface McpAnswer {
  status: number;
  body: unknown;
  session: string | null;
}

/** The header MCP's Streamable HTTP transport names for the session id. */
export const SESSION_HEADER = "Mcp-Session-Id";

/**
 * The Inspector's one session with the desk's MCP server. The desk names a client by the session its `initialize` opened, so the
 * session id of that answer is kept and sent with every later call (`post` gets it as its second argument). A desk that forgot the
 * session (idle for hours, or restarted) answers 404: the channel then opens a new session with the Inspector's own `initialize`
 * and asks again, once. `post` does the one HTTP request; everything here is the logic around it.
 */
export function inspectorChannel(post: (request: RpcRequest, session: string | null) => Promise<McpAnswer>): { send(request: RpcRequest): Promise<McpAnswer>; readonly session: string | null } {
  let session: string | null = null;
  const initialize = async (request: RpcRequest): Promise<McpAnswer> => {
    // an initialize always starts a session, whatever id it held before
    const answer = await post(request, null);
    session = answer.status === 200 ? answer.session : null;
    return answer;
  };
  return {
    get session() {
      return session;
    },
    async send(request) {
      if (request.method === "initialize") return initialize(request);
      const answer = await post(request, session);
      if (answer.status !== 404 || session === null) return answer;
      // the desk does not know the session any more: open another and ask again (only once: a second 404 is the answer)
      session = null;
      const reopened = await initialize(rpcRequest(request.id, "initialize", initializeParams()));
      return reopened.status === 200 && session !== null ? post(request, session) : reopened;
    },
  };
}

export function callParams(name: string, args: Record<string, unknown>): Record<string, unknown> {
  return { name, arguments: args };
}

/** The tools of a `tools/list` answer; nothing for an answer that is not one. */
export function toolsOf(body: unknown): ToolSpec[] {
  const list = (body as { result?: { tools?: unknown } } | null)?.result?.tools;
  if (!Array.isArray(list)) return [];
  return list
    .filter((tool): tool is Record<string, unknown> => typeof tool === "object" && tool !== null && typeof (tool as { name?: unknown }).name === "string")
    .map((tool) => ({
      name: tool.name as string,
      title: typeof tool.title === "string" ? tool.title : (tool.name as string),
      description: typeof tool.description === "string" ? tool.description : "",
      inputSchema: (typeof tool.inputSchema === "object" && tool.inputSchema !== null ? tool.inputSchema : { type: "object", properties: {} }) as JsonSchema,
    }));
}

/**
 * The tools the Inspector offers: those of the list that the desk's own view says are on (the tools
 * of `GET /api/mcp`), in the view's order. In the sandbox the simulator's list is the list.
 */
export function offered(listed: readonly ToolSpec[], enabledNames: readonly string[] | null): ToolSpec[] {
  if (enabledNames === null) return [...listed];
  const by = new Map(listed.map((tool) => [tool.name, tool]));
  return enabledNames.map((name) => by.get(name)).filter((tool): tool is ToolSpec => tool !== undefined);
}

// the answer

export type OutcomeKind = "ok" | "tool-error" | "rpc-error" | "refused" | "unreadable";

export interface Outcome {
  kind: OutcomeKind;
  /** the tool's data (`structuredContent`, or the text of the answer read as JSON); absent for an error */
  value?: unknown;
  /** what to show: the data as pretty JSON, or the error's words */
  text: string;
}

/** The text of an answer's first piece of text content. */
function contentText(result: { content?: unknown }): string {
  const first = Array.isArray(result.content) ? (result.content as { type?: string; text?: unknown }[]).find((part) => part?.type === "text" && typeof part.text === "string") : undefined;
  return typeof first?.text === "string" ? first.text : "";
}

/**
 * Reads the answer of a `tools/call`: the tool's data, the tool's own error (it ran and failed: the model
 * can read it), a JSON-RPC error (the call was not valid, or the tool is not offered), or a refusal of the
 * server itself (off, wrong token: an HTTP status with a JSON-RPC error body).
 */
export function outcomeOf(status: number, body: unknown): Outcome {
  if (typeof body !== "object" || body === null) return { kind: "unreadable", text: `the answer was not JSON (HTTP ${status})` };
  const answer = body as { error?: { code?: number; message?: string }; result?: { isError?: boolean; structuredContent?: unknown; content?: unknown } };
  if (answer.error) {
    const text = answer.error.message ?? "the server answered an error";
    return { kind: status >= 400 && status !== 400 ? "refused" : "rpc-error", text: answer.error.code !== undefined && status < 400 ? `${text} (code ${answer.error.code})` : text };
  }
  const result = answer.result;
  if (!result) return { kind: "unreadable", text: `the answer holds no result (HTTP ${status})` };
  if (result.isError) return { kind: "tool-error", text: contentText(result) || "the tool failed and said nothing" };
  if (result.structuredContent !== undefined) return { kind: "ok", value: result.structuredContent, text: JSON.stringify(result.structuredContent, null, 2) };
  const text = contentText(result);
  try {
    const value: unknown = JSON.parse(text);
    return { kind: "ok", value, text: JSON.stringify(value, null, 2) };
  } catch {
    return { kind: "ok", value: text, text };
  }
}

/** Why a call that is not a tool's (initialize, tools/list) did not work: the server's own words, or that it said nothing readable; null when it worked. */
export function rpcFailure(status: number, body: unknown): string | null {
  if (typeof body !== "object" || body === null) return `the answer was not JSON (HTTP ${status})`;
  const answer = body as { error?: { message?: string }; result?: unknown };
  if (answer.error) return answer.error.message ?? "the server answered an error";
  return answer.result === undefined ? `the answer holds no result (HTTP ${status})` : null;
}

/** The size of an answer, in bytes of its JSON as the wire carries it. */
export function answerBytes(body: unknown): number {
  const text = JSON.stringify(body) ?? "";
  return typeof TextEncoder === "undefined" ? text.length : new TextEncoder().encode(text).length;
}

/** "42 ms" under a second, "1.3 s" over it. */
export function elapsedText(ms: number): string {
  return ms < 1000 ? `${Math.max(0, Math.round(ms))} ms` : `${(ms / 1000).toFixed(1)} s`;
}

// the tree of an answer

/** How many keys or items an object or list shows before "show all". */
export const TREE_SHOWN = 100;

export type TreeKind = "object" | "array" | "string" | "number" | "boolean" | "null";

export function treeKind(value: unknown): TreeKind {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return "array";
  const type = typeof value;
  return type === "object" ? "object" : type === "string" ? "string" : type === "boolean" ? "boolean" : "number";
}

/** The line a collapsed object or list leaves: "{ 5 keys }", "[ 12 items ]". */
export function collapsedText(value: unknown): string {
  const kind = treeKind(value);
  if (kind === "array") {
    const n = (value as unknown[]).length;
    return n === 0 ? "[ ]" : `[ ${n} item${n === 1 ? "" : "s"} ]`;
  }
  if (kind === "object") {
    const n = Object.keys(value as object).length;
    return n === 0 ? "{ }" : `{ ${n} key${n === 1 ? "" : "s"} }`;
  }
  return "";
}

/** A leaf as it is written in JSON. */
export function leafText(value: unknown): string {
  return value === undefined ? "null" : JSON.stringify(value);
}

/** Whether a node starts open: the top two levels, so the answer's shape is in view and its long lists are not. */
export function startsOpen(depth: number): boolean {
  return depth < 2;
}
