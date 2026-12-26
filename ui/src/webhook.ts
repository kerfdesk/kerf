// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Setup -> Extensions & API -> Signed webhook: the examples that sign a request the way the desk
// checks it, and the small texts of that section. No DOM and no React in here, so it is tested on
// its own (tests/webhook.test.mjs): each example is run against a reference HMAC.
//
// What the desk checks: `X-Kerf-Timestamp` is the unix time in milliseconds, `X-Kerf-Signature` is
// `v1=` and the hex of HMAC-SHA256(secret, "<timestamp>.<raw body>").

// with its extension, so node --test loads this module as it is
import type { WebhookStatus } from "./types";

export type HookExampleKind = "curl" | "python" | "node";

export const HOOK_EXAMPLE_LABELS: Record<HookExampleKind, string> = { curl: "cURL", python: "Python", node: "Node" };

/** The signal every example sends: the same JSON as `POST /api/ext/v1/signals`. */
export const HOOK_SIGNAL = { signal_id: "relay-42", action: "maker_buy", coin: "BTC", size_usd: 250, sl_pct: 1.5 } as const;

/** What the desk answers to a request it refuses: [status, code, why]. */
export const HOOK_REFUSALS: readonly (readonly [number, string, string])[] = [
  [401, "signature_missing", "no timestamp or no signature header"],
  [401, "signature_malformed", "the timestamp is not digits, or the signature is not v1= and 64 hex digits"],
  [401, "bad_signature", "the signature is not that of this body, timestamp and secret"],
  [401, "outside_window", "the timestamp is further from this machine's clock than the window"],
  [401, "before_start", "signed before this desk started"],
  [409, "replayed", "this exact signed request was accepted already"],
  [429, "rate_limited", "over the request limit"],
  [404, "disabled", "the webhook or the automation API is off"],
  [403, "browser_refused", "the request carried an Origin or Sec-Fetch-* header: a web page's"],
  [413, "payload_too_large", "the body is over the size limit"],
];

/** A string as a single-quoted shell word. */
function shellWord(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/**
 * A program that signs the signal and sends it to the webhook. The secret is read from its file
 * (`secret_file` of the status) when the program runs: it is never pasted into the program.
 */
export function hookExample(kind: HookExampleKind, options: { url: string; secretFile: string }): string {
  const body = JSON.stringify(HOOK_SIGNAL);
  const { url, secretFile } = options;
  switch (kind) {
    case "curl":
      return [
        "# sh, bash or zsh with curl and openssl (on Windows: Git Bash). Signs \"<timestamp>.<body>\" with HMAC-SHA256.",
        "# Run it again a second later: the answer says \"deduplicated\": true.",
        `URL=${shellWord(url)}`,
        `SECRET=$(cat ${shellWord(secretFile)})`,
        `BODY=${shellWord(body)}`,
        "TS=\"$(date +%s)000\"",
        "SIG=$(printf '%s.%s' \"$TS\" \"$BODY\" | openssl dgst -sha256 -hmac \"$SECRET\" | sed 's/^.* //')",
        "",
        "curl -s -X POST \"$URL\" \\",
        "  -H \"Content-Type: application/json\" \\",
        "  -H \"X-Kerf-Timestamp: $TS\" \\",
        "  -H \"X-Kerf-Signature: v1=$SIG\" \\",
        "  -H \"X-Kerf-Source: curl\" \\",
        "  --data-binary \"$BODY\"",
      ].join("\n");
    case "python":
      return [
        "# Python 3, standard library only.",
        "import hashlib, hmac, json, time, urllib.error, urllib.request",
        "",
        `URL = ${JSON.stringify(url)}`,
        `SECRET_FILE = ${JSON.stringify(secretFile)}`,
        "",
        "secret = open(SECRET_FILE).read().strip()",
        `body = json.dumps(${JSON.stringify(HOOK_SIGNAL)}).encode()`,
        "timestamp = str(int(time.time() * 1000))",
        "signature = hmac.new(secret.encode(), timestamp.encode() + b\".\" + body, hashlib.sha256).hexdigest()",
        "",
        "request = urllib.request.Request(URL, data=body, method=\"POST\", headers={",
        "    \"Content-Type\": \"application/json\",",
        "    \"X-Kerf-Timestamp\": timestamp,",
        "    \"X-Kerf-Signature\": \"v1=\" + signature,",
        "    \"X-Kerf-Source\": \"python\",",
        "})",
        "try:",
        "    with urllib.request.urlopen(request, timeout=10) as answer:",
        "        print(answer.status, answer.read().decode())",
        "except urllib.error.HTTPError as refused:  # {\"ok\": false, \"error\": {code, message, hint}}",
        "    print(refused.code, refused.read().decode())",
      ].join("\n");
    case "node":
      return [
        "// Node 18 or newer, standard library only: save as hook.cjs and run `node hook.cjs`.",
        "// node:http, not fetch: Node's fetch adds Sec-Fetch-Mode, and the desk refuses that as a web page's request.",
        "const http = require(\"node:http\");",
        "const { createHmac } = require(\"node:crypto\");",
        "const { readFileSync } = require(\"node:fs\");",
        "",
        `const hookUrl = ${JSON.stringify(url)};`,
        `const secretFile = ${JSON.stringify(secretFile)};`,
        "",
        "const secret = readFileSync(secretFile, \"utf8\").trim();",
        `const body = JSON.stringify(${JSON.stringify(HOOK_SIGNAL)});`,
        "const timestamp = String(Date.now());",
        "const signature = createHmac(\"sha256\", secret).update(`${timestamp}.${body}`).digest(\"hex\");",
        "",
        "const request = http.request(",
        "  hookUrl,",
        "  {",
        "    method: \"POST\",",
        "    headers: {",
        "      \"Content-Type\": \"application/json\",",
        "      \"Content-Length\": Buffer.byteLength(body),",
        "      \"X-Kerf-Timestamp\": timestamp,",
        "      \"X-Kerf-Signature\": `v1=${signature}`,",
        "      \"X-Kerf-Source\": \"node\",",
        "    },",
        "  },",
        "  (answer) => {",
        "    let text = \"\";",
        "    answer.setEncoding(\"utf8\");",
        "    answer.on(\"data\", (chunk) => (text += chunk));",
        "    answer.on(\"end\", () => console.log(answer.statusCode, text));",
        "  },",
        ");",
        "request.on(\"error\", (error) => console.error(error.message));",
        "request.end(body);",
      ].join("\n");
  }
}

/** Why the replay window cannot be saved as typed; `null` when it can. */
export function windowProblem(text: string, range: readonly [number, number]): string | null {
  const [low, high] = range;
  const seconds = Number(text);
  return text.trim() !== "" && Number.isInteger(seconds) && seconds >= low && seconds <= high ? null : `a whole number of seconds from ${low} to ${high}`;
}

/** The secret as the screen shows it until Show is pressed. */
export function maskedSecret(secret: string | null): string {
  return secret ? `${"•".repeat(10)}${secret.slice(-6)}` : "none yet - switching the webhook on creates it";
}

/** What the desk enforces, in one line. */
export function limitsText(webhook: Pick<WebhookStatus, "per_s" | "burst" | "body_limit" | "window_s">): string {
  return `${webhook.per_s}/s with bursts of ${webhook.burst} (429 beyond) · body up to ${Math.round(webhook.body_limit / 1024)} KiB · timestamp within ${webhook.window_s} s of this machine's clock · 409 for a request already accepted`;
}

/** The state chip of the section: the webhook answers only while the automation API is on too. */
export function hookState(webhook: Pick<WebhookStatus, "enabled">, apiOn: boolean): { label: string; on: boolean } {
  if (!webhook.enabled) return { label: "Off", on: false };
  return apiOn ? { label: "Accepting", on: true } : { label: "On, waiting for the API", on: false };
}
