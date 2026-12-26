// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Connect to my server: the requests of the page to its own desk (crates/kerf/src/remote_desk.rs). They go with the
// page's session, as every request of the desk's own page; the automation API, MCP and the bots' door have no such
// routes. A refusal throws the desk's words.

import { get, post } from "./store";
import { readRemote, type RemoteView } from "./connectServer";

export const remoteApi = {
  /** What the desk says of the connection now; `null` where there is no desk to ask (the sandbox, an older desk). */
  view: (): Promise<RemoteView | null> => get("/api/remote").then(readRemote, () => null),
  connect: (server: string): Promise<RemoteView | null> => post("/api/remote/connect", { server }).then(readRemote),
  /** Trust takes the fingerprint that is on the screen: the desk refuses any other */
  trust: (fingerprint: string): Promise<RemoteView | null> => post("/api/remote/trust", { fingerprint }).then(readRemote),
  /** The server's page once more: the desk asks the server for a new link and sends the browser there */
  open: (): Promise<RemoteView | null> => post("/api/remote/open").then(readRemote),
  disconnect: (): Promise<RemoteView | null> => post("/api/remote/disconnect").then(readRemote),
};
