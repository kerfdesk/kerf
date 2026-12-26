// The account taken from the browser wallet (src/walletPick.ts): which one the wallet gives, what is said of it before the first signature,
// and the flow that goes on with the one the person saw and with no other. Pure functions: no browser.
import assert from "node:assert/strict";
import { test } from "node:test";
import { newMemory, runOnboarding } from "../src/onboarding.ts";
import { humanProblem } from "../src/setupSteps.ts";
import { accountsOf, askAccounts, chooseAnother, pickVerdict } from "../src/walletPick.ts";

const A = `0x${"a1".repeat(20)}`;
const B = `0x${"b2".repeat(20)}`;
const preview = (patch) => ({ address: A, network: "mainnet", role: { kind: "master" }, balance: { collateral_usd: 120, available_usd: 100 }, mode_label: "Standard", saved: false, name: null, ...patch });

test("the wallet's answer: the first account is the one it is on; none, or something that is no EVM address, is said in plain words", async () => {
  assert.deepEqual(accountsOf([A]), { address: A, others: 0 });
  assert.deepEqual(accountsOf([B, A, A]), { address: B, others: 2 });
  for (const none of [[], null, undefined, "", [null]]) assert.throws(() => accountsOf(none), /returned no account/);
  assert.throws(() => accountsOf(["5Hb1xYsolana"]), /not an Ethereum address/);
  assert.deepEqual(await askAccounts({ request: async ({ method }) => (method === "eth_requestAccounts" ? [A] : null) }), { address: A, others: 0 });
  const said = humanProblem("The wallet returned no account. Unlock it, connect an account to this page and press the button again.");
  assert.deepEqual([said.title, said.fix], ["The wallet gave no account", "Unlock it, connect an account to this page and press the button again."]);
  assert.match(humanProblem("Request of type 'wallet_requestPermissions' already pending for origin http://127.0.0.1").title, /asking already/);
});

test("another account: the wallet's own list, a list that was shut, and a wallet that shows none", async () => {
  const wallet = (answer) => ({ request: async ({ method }) => (method === "eth_requestAccounts" ? [B] : answer()) });
  assert.deepEqual(await chooseAnother(wallet(() => [])), { what: "chosen", accounts: { address: B, others: 0 } });
  assert.deepEqual(
    await chooseAnother(
      wallet(() => {
        throw { code: 4001, message: "User rejected the request." };
      }),
    ),
    { what: "closed" },
  );
  assert.deepEqual(
    await chooseAnother(
      wallet(() => {
        throw { code: -32601, message: "the method does not exist" };
      }),
    ),
    { what: "none" },
  );
});

test("what is said before the first signature: a funded account may sign, an empty one is told why not, an agent, a vault and a sub-account are not asked", () => {
  const ok = pickVerdict(preview({}));
  assert.deepEqual([ok.kind, ok.text, ok.fix], ["ok", "Master account · $100.00 available", ""]);
  // no margin left, but money is there: the account exists
  assert.equal(pickVerdict(preview({ balance: { collateral_usd: 50, available_usd: 0 } })).kind, "ok");
  const empty = pickVerdict(preview({ balance: { collateral_usd: 0, available_usd: 0 } }));
  assert.deepEqual([empty.kind, empty.text], ["empty", "Master account · No deposits yet"]);
  assert.match(empty.fix, /refuses the approval of an address that never had a deposit.*another coin or on a HIP-3 exchange/);
  const agent = pickVerdict(preview({ role: { kind: "unsupported", reason: "this is an API (agent) wallet, not an account: enter the account that approved it" } }));
  assert.deepEqual([agent.kind, agent.fix], ["refused", "Choose the account itself in your wallet."]);
  assert.match(agent.text, /cannot trade: this is an API \(agent\) wallet/);
  const sub = pickVerdict(preview({ role: { kind: "sub", master: B } }));
  assert.equal(sub.kind, "refused");
  assert.match(sub.text, /^Sub-account of 0xb2b2/);
  assert.match(sub.fix, /signs nothing itself\. Choose its master 0xb2b2/);
  // nothing was read: not a zero, and not a no
  assert.equal(pickVerdict(null).kind, "unread");
  assert.equal(pickVerdict(preview({ role: { kind: "unknown" }, balance: null })).kind, "ok");
});

test("the flow goes on with the account that stood on the screen: on another one nothing is saved, made or signed", async () => {
  const posts = [];
  const asked = [];
  let on = B;
  const hello = { network: "testnet", account: null, account_role: { kind: "unknown" }, agent: null, agent_approved: null, builder: { active: true, approved_tenths: 0, max_fee_bps: 0.5 } };
  const deps = {
    ethereum: {
      request: async ({ method }) => {
        asked.push(method);
        if (method === "eth_requestAccounts") return [on];
        if (method === "eth_chainId") return "0x89";
        return "0xsigned";
      },
    },
    post: async (path, body) => {
      posts.push({ path, body });
      if (path.endsWith("/account")) Object.assign(hello, { account: body.address, account_role: { kind: "master" } });
      if (path.endsWith("/agent")) return Object.assign(hello, { agent: A, agent_approved: false });
      if (path.endsWith("/typed-data")) return { typed_data: {}, action: { type: body.kind }, nonce: 1, network: body.network };
      if (path.endsWith("/submit")) {
        if (body.action.type === "approveAgent") hello.agent_approved = true;
        else hello.builder = { ...hello.builder, approved_tenths: 5 };
      }
      return {};
    },
    hello: () => hello,
    network: "testnet",
    progress: () => {},
    sleep: async () => {},
  };
  const memory = newMemory();
  const stopped = await runOnboarding({ ...deps, chosen: A }, memory);
  assert.equal(stopped.ok, false);
  assert.match(stopped.message, /account in the wallet changed: this page showed 0xa1a1.*now on 0xb2b2.*Nothing was saved or signed/);
  assert.deepEqual([posts, asked], [[], ["eth_requestAccounts"]]);
  assert.equal(humanProblem(stopped.message).title, "The account in the wallet changed");
  // back on it, on any chain (the wallet's chain goes with the request), the same memory: account, key, two signatures
  on = A.toUpperCase().replace("0X", "0x");
  assert.deepEqual(await runOnboarding({ ...deps, chosen: A }, memory), { ok: true });
  assert.deepEqual(posts.map((p) => p.path.split("/").at(-1)), ["account", "agent", "typed-data", "submit", "typed-data", "submit"]);
  assert.deepEqual([posts[2].body.chain_id, posts[2].body.network, asked.filter((m) => m === "eth_signTypedData_v4").length], [137, "testnet", 2]);
});
