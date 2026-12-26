// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Setup, Feeds & MCP: Read endpoints (owner 20.12, RC7 «B»). Addresses of the info API besides Hyperliquid's (a node of one's own with --serve-info,
// a provider) that the bots' reads of the market may go to, each with its budget of a minute. The key is kept in the key store: the page sends it once and
// hears back only "a key is kept". Test asks the same five reads of the address and of Hyperliquid and shows what agreed and what the address does not serve.
// Orders never go there: /exchange is Hyperliquid's only (crates/kerf/src/read_endpoints.rs).

import { useEffect, useState } from "react";
import { explainError } from "../../errors";
import { cx } from "../../format";
import { get, post } from "../../store";
import { toast } from "../../toast";
import { ErrorLine } from "../ui";
import { Block, Note } from "./shared";

export interface ReadEndpointRow {
  url: string;
  host: string;
  header: string;
  key_kept: boolean;
  budget: number;
  used_60s: number;
  reads?: number;
  fails?: number;
  not_served: string[];
}

interface Listed {
  endpoints: ReadEndpointRow[];
  default_budget: number;
  max: number;
  notes?: string[];
}

export interface TestRow {
  kind: string;
  state: "match" | "differs" | "not_served" | "answered";
  note: string;
}

interface Draft {
  url: string;
  header: string;
  key: string;
  drop_key: boolean;
  budget: number;
  key_kept: boolean;
}

const fromRow = (r: ReadEndpointRow): Draft => ({ url: r.url, header: r.header, key: "", drop_key: false, budget: r.budget, key_kept: r.key_kept });

/** The words of a Test's row: "l2Book · same · best bid …". */
export function testWord(row: TestRow): string {
  const word = row.state === "match" ? "same" : row.state === "differs" ? "differs" : row.state === "not_served" ? "not served" : "answered";
  return `${row.kind} · ${word}${row.note ? ` · ${row.note}` : ""}`;
}

/** "used 120 / 600 a minute · not served: candleSnapshot". */
export function endpointLine(r: ReadEndpointRow): string {
  const parts = [`used ${r.used_60s} / ${r.budget} a minute`];
  if (r.not_served.length) parts.push(`not served: ${r.not_served.join(", ")}`);
  return parts.join(" · ");
}

export function ReadEndpointsBlock() {
  const [listed, setListed] = useState<Listed | null>(null);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [tests, setTests] = useState<Record<string, TestRow[]>>({});
  const load = () =>
    get<Listed>("/api/read-endpoints").then(
      (l) => {
        setListed(l);
        setDrafts(l.endpoints.map(fromRow));
      },
      () => setListed(null),
    );
  useEffect(() => {
    void load();
  }, []);
  if (!listed) return null;
  const change = (i: number, part: Partial<Draft>) => setDrafts((d) => d.map((x, j) => (j === i ? { ...x, ...part } : x)));
  const save = async (next: Draft[]) => {
    setBusy(true);
    setError("");
    try {
      const answer = await post<Listed>("/api/read-endpoints", {
        endpoints: next.map((d) => ({ url: d.url, header: d.header, key: d.key, drop_key: d.drop_key, budget: d.budget })),
      });
      setListed(answer);
      setDrafts(answer.endpoints.map(fromRow));
      toast(answer.notes?.length ? answer.notes.join("; ") : "Read endpoints saved", answer.notes?.length ? "warn" : "ok");
    } catch (failed) {
      setError(explainError(failed));
    } finally {
      setBusy(false);
    }
  };
  const test = async (d: Draft) => {
    setBusy(true);
    setError("");
    try {
      const answer = await post<{ reads: TestRow[] }>("/api/read-endpoints/test", { url: d.url, header: d.header, key: d.key });
      setTests((t) => ({ ...t, [d.url]: answer.reads }));
    } catch (failed) {
      setError(explainError(failed));
    } finally {
      setBusy(false);
    }
  };
  const rows = listed.endpoints;
  return (
    <Block
      id="read-endpoints"
      title="Read endpoints"
      hint="More reads for your bots, honestly: your own node or a provider's info API. Orders always go to Hyperliquid."
      details={
        <>
          <Note>A bot's read of the market goes first to the desk's socket, then to these addresses while their budget of the minute lasts and they serve that kind of read, then to api.hyperliquid.xyz. A read of your account never goes here, and neither does an order: /exchange is Hyperliquid's only.</Note>
          <Note>The key is kept in the key store, like the agent's key, and never written to a log. Plain http only to this machine or your own network.</Note>
          <Note>Test sends five reads to the address and to Hyperliquid and compares them: meta, the BTC book, allMids, your account's clearinghouseState (it names your address to that host) and the last 30 minutes of BTC 1m candles.</Note>
        </>
      }
    >
      <div className="space-y-3" data-read-endpoints>
        {drafts.map((d, i) => {
          const row = rows.find((r) => r.url === d.url);
          const result = tests[d.url];
          return (
            <div key={i} className="space-y-1.5 rounded border border-line p-2.5" data-read-endpoint={d.url || "new"}>
              <label className="block text-read text-fg-dim">
                URL
                <input className="field mt-0.5 w-full text-read" value={d.url} placeholder="https://your-node:3001" onChange={(e) => change(i, { url: e.target.value })} data-read-endpoint-url />
              </label>
              <div className="flex flex-wrap gap-2">
                <label className="flex-1 text-read text-fg-dim">
                  Header (optional)
                  <input className="field mt-0.5 w-full text-read" value={d.header} placeholder="x-api-key" onChange={(e) => change(i, { header: e.target.value })} />
                </label>
                <label className="flex-1 text-read text-fg-dim">
                  Key (optional)
                  <input
                    className="field mt-0.5 w-full text-read"
                    type="password"
                    autoComplete="off"
                    value={d.key}
                    placeholder={d.key_kept && !d.drop_key ? "a key is kept" : ""}
                    onChange={(e) => change(i, { key: e.target.value, drop_key: false })}
                    data-read-endpoint-key
                  />
                </label>
                <label className="w-[120px] text-read text-fg-dim">
                  Budget / min
                  <input className="field num mt-0.5 w-full text-read" type="number" min={1} value={d.budget} onChange={(e) => change(i, { budget: Math.max(1, Number(e.target.value) || listed.default_budget) })} />
                </label>
              </div>
              {row && (
                <p className="num text-read text-fg-dim" data-read-endpoint-line>
                  {endpointLine(row)}
                </p>
              )}
              <div className="flex flex-wrap gap-1.5">
                <button type="button" className="btn" disabled={busy || !d.url.trim()} onClick={() => void test(d)} data-read-endpoint-test>
                  Test
                </button>
                {d.key_kept && !d.drop_key && (
                  <button type="button" className="btn" disabled={busy} onClick={() => change(i, { drop_key: true, key: "" })}>
                    Forget key
                  </button>
                )}
                <button type="button" className="btn" disabled={busy} onClick={() => void save(drafts.filter((_, j) => j !== i))}>
                  Remove
                </button>
              </div>
              {result && (
                <ul className="space-y-0.5" data-read-endpoint-result>
                  {result.map((r) => (
                    <li key={r.kind} className={cx("num text-read leading-snug", r.state === "match" ? "text-bid" : r.state === "not_served" ? "text-fg-faint" : r.state === "differs" ? "text-amber" : "text-fg-dim")} data-test-state={r.state}>
                      {testWord(r)}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          );
        })}
        <div className="flex gap-1.5">
          <button
            type="button"
            className="btn"
            disabled={busy || drafts.length >= listed.max}
            onClick={() => setDrafts((d) => [...d, { url: "", header: "", key: "", drop_key: false, budget: listed.default_budget, key_kept: false }])}
            data-read-endpoint-add
          >
            Add endpoint
          </button>
          <button type="button" className="btn btn-strong" disabled={busy} onClick={() => void save(drafts.filter((d) => d.url.trim()))} data-read-endpoints-save>
            Save
          </button>
        </div>
        <ErrorLine message={error} />
      </div>
    </Block>
  );
}
