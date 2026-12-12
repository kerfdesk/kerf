// An INDEPENDENT computation of Hyperliquid L1 action signatures, written from the official
// Python SDK's hyperliquid/utils/signing.py (action_hash, construct_phantom_agent, l1_payload,
// sign_l1_action) and nothing of the Rust code: its own MessagePack encoder, its own Keccak-256,
// its own EIP-712 hashing and its own deterministic (RFC 6979, low-s) secp256k1 signer on BigInt.
// Only node's HMAC-SHA256 is borrowed.
//
// Step 1 checks the script against vectors that the SDK's tests/signing_test.py states (no
// expires_after). Step 2 prints the vectors with expires_after, which no SDK test states.
//
// The key is the SDK tests' own public key (0x0123...0123); it holds nothing.
import { createHmac } from 'node:crypto';

// ---------------------------------------------------------------- Keccak-256
const MASK = (1n << 64n) - 1n;
const RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];
const ROT = [
  [0, 36, 3, 41, 18], [1, 44, 10, 45, 2], [62, 6, 43, 15, 61], [28, 55, 25, 21, 56], [27, 20, 39, 8, 14],
];
const rotl = (x, n) => (n === 0 ? x : ((x << BigInt(n)) | (x >> BigInt(64 - n))) & MASK);
function keccakF(s) {
  for (let round = 0; round < 24; round++) {
    const c = [0, 1, 2, 3, 4].map((x) => s[x] ^ s[x + 5] ^ s[x + 10] ^ s[x + 15] ^ s[x + 20]);
    const d = [0, 1, 2, 3, 4].map((x) => c[(x + 4) % 5] ^ rotl(c[(x + 1) % 5], 1));
    for (let i = 0; i < 25; i++) s[i] ^= d[i % 5];
    const b = new Array(25).fill(0n);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) b[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(s[x + 5 * y], ROT[x][y]);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) s[x + 5 * y] = b[x + 5 * y] ^ (~b[((x + 1) % 5) + 5 * y] & MASK & b[((x + 2) % 5) + 5 * y]);
    s[0] ^= RC[round];
  }
}
function keccak256(bytes) {
  const rate = 136;
  const padded = Buffer.concat([Buffer.from(bytes), Buffer.alloc(rate - (bytes.length % rate))]);
  padded[bytes.length] ^= 0x01;
  padded[padded.length - 1] ^= 0x80;
  const s = new Array(25).fill(0n);
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) s[i] ^= padded.readBigUInt64LE(off + i * 8);
    keccakF(s);
  }
  const out = Buffer.alloc(32);
  for (let i = 0; i < 4; i++) out.writeBigUInt64LE(s[i], i * 8);
  return out;
}

// ---------------------------------------------------------------- MessagePack (what msgpack.packb does)
function pack(v) {
  if (v === null) return Buffer.from([0xc0]);
  if (v === true) return Buffer.from([0xc3]);
  if (v === false) return Buffer.from([0xc2]);
  if (typeof v === 'number' || typeof v === 'bigint') {
    const n = BigInt(v);
    if (n < 0n) throw new Error('no negatives here');
    if (n < 128n) return Buffer.from([Number(n)]);
    if (n < 256n) return Buffer.from([0xcc, Number(n)]);
    if (n < 65536n) { const b = Buffer.alloc(3); b[0] = 0xcd; b.writeUInt16BE(Number(n), 1); return b; }
    if (n < 4294967296n) { const b = Buffer.alloc(5); b[0] = 0xce; b.writeUInt32BE(Number(n), 1); return b; }
    const b = Buffer.alloc(9); b[0] = 0xcf; b.writeBigUInt64BE(n, 1); return b;
  }
  if (typeof v === 'string') {
    const s = Buffer.from(v, 'utf8');
    if (s.length < 32) return Buffer.concat([Buffer.from([0xa0 | s.length]), s]);
    if (s.length < 256) return Buffer.concat([Buffer.from([0xd9, s.length]), s]);
    throw new Error('long string');
  }
  if (Array.isArray(v)) {
    if (v.length >= 16) throw new Error('long array');
    return Buffer.concat([Buffer.from([0x90 | v.length]), ...v.map(pack)]);
  }
  if (v instanceof Map) {
    if (v.size >= 16) throw new Error('big map');
    return Buffer.concat([Buffer.from([0x80 | v.size]), ...[...v].flatMap(([k, x]) => [pack(k), pack(x)])]);
  }
  throw new Error('unsupported ' + typeof v);
}
const M = (...pairs) => new Map(pairs);

// ---------------------------------------------------------------- secp256k1 + RFC 6979
const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const G = [
  0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
  0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n,
];
const mod = (a, m = P) => ((a % m) + m) % m;
function inv(a, m = P) {
  let [lo, hi, x0, x1] = [mod(a, m), m, 1n, 0n];
  while (hi !== 0n) { const q = lo / hi; [lo, hi] = [hi, lo - q * hi]; [x0, x1] = [x1, x0 - q * x1]; }
  return mod(x0, m);
}
function add(p, q) {
  if (!p) return q;
  if (!q) return p;
  if (p[0] === q[0]) {
    if (mod(p[1] + q[1]) === 0n) return null;
    const l = mod(3n * p[0] * p[0] * inv(2n * p[1]));
    const x = mod(l * l - 2n * p[0]);
    return [x, mod(l * (p[0] - x) - p[1])];
  }
  const l = mod((q[1] - p[1]) * inv(q[0] - p[0]));
  const x = mod(l * l - p[0] - q[0]);
  return [x, mod(l * (p[0] - x) - p[1])];
}
function mul(k, p) {
  let r = null;
  for (let q = p; k > 0n; k >>= 1n, q = add(q, q)) if (k & 1n) r = add(r, q);
  return r;
}
const hmac = (key, ...parts) => createHmac('sha256', key).update(Buffer.concat(parts)).digest();
const be32 = (n) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
function rfc6979(d, h1) {
  const x = be32(d);
  const hh = be32(mod(BigInt('0x' + h1.toString('hex')), N));
  let v = Buffer.alloc(32, 1);
  let k = Buffer.alloc(32, 0);
  k = hmac(k, v, Buffer.from([0]), x, hh); v = hmac(k, v);
  k = hmac(k, v, Buffer.from([1]), x, hh); v = hmac(k, v);
  for (;;) {
    v = hmac(k, v);
    const cand = BigInt('0x' + v.toString('hex'));
    if (cand >= 1n && cand < N) return cand;
    k = hmac(k, v, Buffer.from([0])); v = hmac(k, v);
  }
}
function sign(digest, keyHex) {
  const d = BigInt(keyHex);
  const z = BigInt('0x' + digest.toString('hex'));
  const k = rfc6979(d, digest);
  const R = mul(k, G);
  let r = mod(R[0], N);
  let s = mod(inv(k, N) * (z + r * d), N);
  let recid = (R[1] & 1n ? 1 : 0) | (R[0] >= N ? 2 : 0);
  if (s > N / 2n) { s = N - s; recid ^= 1; }
  return { r: '0x' + r.toString(16), s: '0x' + s.toString(16), v: 27 + recid };
}

// ---------------------------------------------------------------- the SDK's action_hash / sign_l1_action
const addr = (hex) => Buffer.from(hex.replace(/^0x/, ''), 'hex');
function actionHash(action, vault, nonce, expiresAfter) {
  const nonceBytes = Buffer.alloc(8); nonceBytes.writeBigUInt64BE(BigInt(nonce));
  const parts = [pack(action), nonceBytes];
  parts.push(vault === null ? Buffer.from([0]) : Buffer.concat([Buffer.from([1]), addr(vault)]));
  if (expiresAfter !== null) {
    const e = Buffer.alloc(8); e.writeBigUInt64BE(BigInt(expiresAfter));
    parts.push(Buffer.from([0]), e);
  }
  return keccak256(Buffer.concat(parts));
}
const word = (n) => be32(BigInt(n));
function signL1(keyHex, action, vault, nonce, expiresAfter, mainnet) {
  const connectionId = actionHash(action, vault, nonce, expiresAfter);
  const domain = keccak256(Buffer.concat([
    keccak256(Buffer.from('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)')),
    keccak256(Buffer.from('Exchange')), keccak256(Buffer.from('1')), word(1337), Buffer.alloc(32),
  ]));
  const agent = keccak256(Buffer.concat([
    keccak256(Buffer.from('Agent(string source,bytes32 connectionId)')),
    keccak256(Buffer.from(mainnet ? 'a' : 'b')), connectionId,
  ]));
  const digest = keccak256(Buffer.concat([Buffer.from([0x19, 0x01]), domain, agent]));
  return { connectionId: connectionId.toString('hex'), ...sign(digest, keyHex) };
}

// ---------------------------------------------------------------- the actions
const KEY = '0x0123456789012345678901234567890123456789012345678901234567890123'; // the SDK tests' key
const VAULT = '0x1719884eb866cb12b2287399b15f7db5e7d775ea'; // the SDK tests' vault
// {"type": "order", "orders": [{"a": 1, "b": True, "p": "100", "s": "100", "r": False,
//   "t": {"limit": {"tif": "Gtc"}}}], "grouping": "na"}  (test_l1_action_signing_order_matches)
const order = M(['type', 'order'], ['orders', [M(['a', 1], ['b', true], ['p', '100'], ['s', '100'], ['r', false], ['t', M(['limit', M(['tif', 'Gtc'])])])]], ['grouping', 'na']);
// {"type": "cancel", "cancels": [{"a": 0, "o": 5}]} style action for a second shape
const cancel = M(['type', 'cancel'], ['cancels', [M(['a', 0], ['o', 5])]]);

// Step 1: what the SDK's tests state (expires_after None): must match, or the script is wrong.
const sdk = [
  ['SDK test_l1_action_signing_order_matches, mainnet', signL1(KEY, order, null, 0, null, true),
    { r: 'd65369825a9df5d80099e513cce430311d7d26ddf477f5b3a33d2806b100d78e', s: '2b54116ff64054968aa237c20ca9ff68000f977c93289157748a3162b6ea940e', v: 28 }],
  ['SDK test_l1_action_signing_order_matches, testnet', signL1(KEY, order, null, 0, null, false),
    { r: '82b2ba28e76b3d761093aaded1b1cdad4960b3af30212b343fb2e6cdfa4e3d54', s: '6b53878fc99d26047f4d7e8c90eb98955a109f44209163f52d8dc4278cbbd9f5', v: 27 }],
];
let ok = true;
const num = (hex) => BigInt(hex.startsWith('0x') ? hex : '0x' + hex);
for (const [name, got, want] of sdk) {
  const same = num(got.r) === num(want.r) && num(got.s) === num(want.s) && got.v === want.v;
  ok &&= same;
  console.log(same ? 'OK   ' : 'FAIL ', name);
}
if (!ok) { console.log('the script does not reproduce the SDK vectors: stop'); process.exit(1); }

// Step 2: vectors WITH expires_after (not stated by any SDK test).
const NONCE = 1_700_000_000_000;
const EXPIRES = 1_700_000_030_000;
const out = [];
for (const [name, action, vault, expires] of [
  ['order, expires', order, null, EXPIRES],
  ['order, vault + expires', order, VAULT, EXPIRES],
  ['cancel, expires', cancel, null, EXPIRES],
  ['order, no expires (control)', order, null, null],
]) {
  for (const mainnet of [true, false]) {
    const sig = signL1(KEY, action, vault, NONCE, expires, mainnet);
    out.push({ name, network: mainnet ? 'mainnet' : 'testnet', nonce: NONCE, expires, ...sig });
  }
}
for (const o of out) console.log(JSON.stringify(o));
