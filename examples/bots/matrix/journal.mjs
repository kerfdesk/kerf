// Stands between a bot and KERF and writes one line for every request: the library's name, the type of the question or
// of the action, the HTTP status and, when it was refused, the words. `node journal.mjs <listen port> <KERF port> <file>`;
// the bot's address is then http://127.0.0.1:<listen port>/<library>/hl/<token>.
import fs from "node:fs";
import http from "node:http";
import net from "node:net";

const [listen, kerf, file] = [Number(process.argv[2]), Number(process.argv[3]), process.argv[4]];
const out = fs.createWriteStream(file, { flags: "a" });
const note = (row) => out.write(`${JSON.stringify({ t: new Date().toISOString(), ...row })}\n`);
const split = (url) => {
  const [, library, ...rest] = url.split("/");
  return { library, path: `/${rest.join("/")}`, route: rest[rest.length - 1] };
};

// the port in `Host` and `Origin` is KERF's: it compares the two
const here = (headers) => ({ ...headers, host: `127.0.0.1:${kerf}`, ...(headers.origin ? { origin: headers.origin.replace(`:${listen}`, `:${kerf}`) } : {}) });

const server = http.createServer(async (req, res) => {
  const { library, path, route } = split(req.url);
  const parts = [];
  for await (const part of req) parts.push(part);
  const body = Buffer.concat(parts);
  const headers = here(req.headers);
  const up = http.request({ host: "127.0.0.1", port: kerf, path, method: req.method, headers }, async (answer) => {
    const got = [];
    for await (const part of answer) got.push(part);
    const text = Buffer.concat(got);
    let asked = {};
    let said = {};
    try { asked = JSON.parse(body); } catch { /* not JSON: the type stays empty */ }
    try { said = JSON.parse(text); } catch { /* the same */ }
    const errors = said?.response?.data?.statuses?.flatMap?.((s) => (s?.error ? [s.error] : [])) ?? [];
    const refused = said?.status === "err" ? String(said.response) : answer.statusCode >= 400 ? String(said?.msg ?? "") : errors[0];
    note({ library, route, type: asked.action?.type ?? asked.type ?? "", status: answer.statusCode, ...(refused ? { refused: refused.slice(0, 200) } : {}) });
    res.writeHead(answer.statusCode, answer.headers);
    res.end(text);
  });
  up.on("error", (e) => { note({ library, route, status: 0, refused: e.message }); res.writeHead(502); res.end(); });
  up.end(body);
});
server.on("upgrade", (req, socket, head) => {
  const { library, path } = split(req.url);
  note({ library, route: "ws", type: "connect" });
  const up = net.connect(kerf, "127.0.0.1", () => {
    const lines = Object.entries(here(req.headers)).map(([k, v]) => `${k}: ${v}`);
    up.write(`GET ${path} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`);
    if (head.length) up.write(head);
    up.pipe(socket);
    socket.pipe(up);
  });
  const end = () => { up.destroy(); socket.destroy(); };
  for (const s of [up, socket]) { s.on("error", end); s.on("close", end); }
});
server.listen(listen, "127.0.0.1", () => console.log(`journal on ${listen}`));
