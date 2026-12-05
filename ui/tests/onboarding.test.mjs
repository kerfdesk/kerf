// Setup's one-click onboarding (src/onboarding.ts) against a fake wallet and a fake core: the whole
// run, a retry that resumes from the step that failed, the account that must sign, the network
// check, and the steps that are skipped because they are done. Run: npm test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { approveWithWallet, checkApprovals, feeApproved, LINK_NOT_MADE, NATIVE_NO_WALLET, newMemory, NO_WALLET_IN_BROWSER, openWalletPage, runOnboarding, STEP_LABELS, STEP_ORDER, walletLink, walletPageNotice } from "../src/onboarding.ts";

const WALLET = "0x8c967e73e7b15087c42a10d344cff4c96d877f1d";
const OTHER = "0x1111111111111111111111111111111111111111";
const SUB = "0x035605fc2f24d65300227189025e90a0d947f16c";
const AGENT = "0xa9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9";
const CHAIN = "0x66eee";

/**
 * A wallet and a core that answer like the real ones. `lagMs`: how long after a submitted approval
 * the core's `hello` shows it (on the fake clock the flow's own sleeps move).
 */
function setup({ hello = {}, wallet = WALLET, lagMs = 0, preparedNetwork = null, withWallet = true } = {}) {
  let now = 0;
  const pending = [];
  const core = {
    network: "testnet",
    account: null,
    account_role: { kind: "unknown" },
    agent: null,
    agent_approved: null,
    builder: { active: true, approved_tenths: null, max_fee_bps: 0.5 },
    ...hello,
  };
  const log = { posts: [], wallet: [], progress: [], nonce: 0 };
  const rig = { rejectSigning: false, wallet };
  const settleDue = () => {
    for (const item of pending.splice(0)) {
      if (item.at <= now) item.apply();
      else pending.push(item);
    }
  };
  const ethereum = withWallet
    ? {
        async request({ method, params }) {
          log.wallet.push({ method, params });
          if (method === "eth_requestAccounts") return [rig.wallet];
          if (method === "eth_chainId") return CHAIN;
          if (method === "eth_signTypedData_v4") {
            if (rig.rejectSigning) throw { code: 4001, message: "User rejected the request." };
            return "0xsigned";
          }
          throw new Error(`unexpected wallet call ${method}`);
        },
      }
    : undefined;
  const post = async (path, body = {}) => {
    log.posts.push({ path, body });
    switch (path) {
      case "/api/onboarding/account":
        core.account = body.address;
        core.account_role = { kind: "master" };
        return {};
      case "/api/onboarding/agent":
        core.agent = AGENT;
        core.agent_approved = false;
        return { agent: AGENT };
      case "/api/onboarding/typed-data":
        return { typed_data: { kind: body.kind, signer: body.signer }, action: { type: body.kind }, nonce: (log.nonce += 1), network: preparedNetwork ?? body.network };
      case "/api/onboarding/submit":
        pending.push({
          at: now + lagMs,
          apply: () => {
            if (body.action.type === "approveAgent") core.agent_approved = true;
            else core.builder = { ...core.builder, approved_tenths: 5 };
          },
        });
        return {};
      default:
        throw new Error(`unexpected request ${path}`);
    }
  };
  const deps = (extra = {}) => ({
    ethereum,
    post,
    hello: () => {
      settleDue();
      return core;
    },
    network: "testnet",
    progress: (steps) => log.progress.push(steps),
    sleep: async (ms) => {
      now += ms;
    },
    clock: () => now,
    ...extra,
  });
  const states = () => Object.fromEntries(log.progress.at(-1).map((step) => [step.id, step.status]));
  const signatures = () => log.wallet.filter((call) => call.method === "eth_signTypedData_v4");
  const paths = () => log.posts.map((p) => p.path);
  return { core, log, rig, deps, states, signatures, paths, tick: (ms) => (now += ms) };
}

test("the whole flow from an empty desk: account, agent, both approvals, then Hyperliquid shows them", async () => {
  const t = setup();
  const result = await runOnboarding(t.deps(), newMemory());
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(t.paths(), [
    "/api/onboarding/account",
    "/api/onboarding/agent",
    "/api/onboarding/typed-data",
    "/api/onboarding/submit",
    "/api/onboarding/typed-data",
    "/api/onboarding/submit",
  ]);
  assert.deepEqual(t.log.posts[0].body, { address: WALLET }, "the wallet's address is the account");
  const typed = t.log.posts.filter((p) => p.path === "/api/onboarding/typed-data");
  assert.deepEqual(typed.map((p) => p.body.kind), ["approveAgent", "approveBuilderFee"]);
  for (const p of typed) assert.deepEqual([p.body.chain_id, p.body.network, p.body.signer], [parseInt(CHAIN, 16), "testnet", WALLET], "the signer is passed to the core with the chain and the network");
  const submits = t.log.posts.filter((p) => p.path === "/api/onboarding/submit");
  assert.deepEqual(submits.map((p) => [p.body.action.type, p.body.signature, p.body.network]), [["approveAgent", "0xsigned", "testnet"], ["approveBuilderFee", "0xsigned", "testnet"]]);
  assert.equal(t.signatures().length, 2);
  assert.deepEqual(t.signatures()[0].params[0], WALLET, "the wallet signs as itself");
  assert.deepEqual(t.states(), { connect: "done", account: "done", agent: "done", approveAgent: "done", approveFee: "done", confirm: "done" });
  assert.equal(t.core.agent_approved, true);
  assert.equal(feeApproved(t.core.builder), true);
  // the stepper was shown while it ran: the first frame is all pending, a step was running in between
  assert.ok(t.log.progress[0].every((step) => step.status === "pending"));
  assert.ok(t.log.progress.some((steps) => steps.some((step) => step.status === "running")));
  assert.deepEqual(t.log.progress.at(-1).map((step) => step.label), STEP_ORDER.map((id) => STEP_LABELS[id]));
});

test("a step that fails stops the flow, names the step and the reason, and a retry resumes from it", async () => {
  // the core's hello is slow to show the first approval: the retry must not ask for it again
  const t = setup({ lagMs: 60_000 });
  const memory = newMemory();
  // the first signature goes through, the second is declined in the wallet
  let signed = 0;
  const wallet = t.deps().ethereum;
  const original = wallet.request.bind(wallet);
  wallet.request = async (args) => {
    if (args.method === "eth_signTypedData_v4" && (signed += 1) === 2) throw { code: 4001, message: "User rejected the request." };
    return original(args);
  };
  const first = await runOnboarding(t.deps({ ethereum: wallet }), memory);
  assert.equal(first.ok, false);
  assert.equal(first.step, "approveFee");
  assert.match(first.message, /declined in the wallet/);
  assert.match(first.message, /User rejected the request/);
  assert.deepEqual(t.states(), { connect: "done", account: "done", agent: "done", approveAgent: "done", approveFee: "failed", confirm: "pending" });
  assert.match(t.log.progress.at(-1).find((step) => step.id === "approveFee").error, /declined in the wallet/);
  const before = t.paths().length;

  // press again: nothing that is done is done twice, even though the desk still shows the agent unapproved
  assert.notEqual(t.core.agent_approved, true, "the desk has not caught up");
  const second = await runOnboarding(t.deps({ ethereum: wallet, waitMs: 120_000 }), memory);
  assert.deepEqual(second, { ok: true });
  const after = t.log.posts.slice(before);
  assert.deepEqual(after.map((p) => p.path), ["/api/onboarding/typed-data", "/api/onboarding/submit"], "only the builder fee is signed again");
  assert.equal(after[0].body.kind, "approveBuilderFee");
  assert.equal(t.paths().filter((p) => p === "/api/onboarding/account").length, 1);
  assert.equal(t.paths().filter((p) => p === "/api/onboarding/agent").length, 1);
  assert.equal(t.log.posts.filter((p) => p.body.kind === "approveAgent").length, 1);
  assert.deepEqual(t.states(), { connect: "done", account: "skipped", agent: "skipped", approveAgent: "skipped", approveFee: "done", confirm: "done" });
});

test("an account is saved and the wallet is on another address: the flow stops and names who must sign", async () => {
  const t = setup({ hello: { account: WALLET, account_role: { kind: "master" } }, wallet: OTHER });
  const result = await runOnboarding(t.deps(), newMemory());
  assert.equal(result.ok, false);
  assert.equal(result.step, "account");
  assert.match(result.message, new RegExp(`saved account is ${WALLET}`));
  assert.match(result.message, new RegExp(`wallet is on ${OTHER}`));
  assert.match(result.message, /Switch to 0x8c96/);
  assert.deepEqual(t.paths(), [], "nothing was sent to the core");
  assert.equal(t.signatures().length, 0, "nothing was signed");
  assert.deepEqual(t.states(), { connect: "done", account: "failed", agent: "pending", approveAgent: "pending", approveFee: "pending", confirm: "pending" });
});

test("a sub-account is signed for by its master: the wallet of the master goes on, another stops with the master named", async () => {
  const hello = { account: SUB, account_role: { kind: "sub", master: WALLET }, agent: AGENT, agent_approved: false };
  const good = setup({ hello, wallet: WALLET });
  const ok = await runOnboarding(good.deps(), newMemory());
  assert.deepEqual(ok, { ok: true });
  assert.ok(good.log.posts.filter((p) => p.path === "/api/onboarding/typed-data").every((p) => p.body.signer === WALLET), "the master signs");
  assert.ok(!good.paths().includes("/api/onboarding/account"), "the sub-account stays the account");
  assert.match(good.log.progress.at(-1).find((step) => step.id === "account").detail, new RegExp(`sub-account ${SUB}, signed by its master ${WALLET}`));

  const bad = setup({ hello, wallet: SUB });
  const refused = await runOnboarding(bad.deps(), newMemory());
  assert.equal(refused.ok, false);
  assert.equal(refused.step, "account");
  assert.match(refused.message, new RegExp(`${SUB} is a sub-account: its master ${WALLET} signs`));
  assert.equal(bad.signatures().length, 0);
});

test("the core prepared the approval for another network: nothing is signed", async () => {
  const t = setup({ preparedNetwork: "mainnet" });
  const result = await runOnboarding(t.deps(), newMemory());
  assert.equal(result.ok, false);
  assert.equal(result.step, "approveAgent");
  assert.match(result.message, /Network mismatch: the desk shows TESTNET, the approval was prepared for MAINNET\. Nothing was signed/);
  assert.equal(t.signatures().length, 0);
  assert.ok(!t.paths().includes("/api/onboarding/submit"));
  // a core that names no network is refused the same way
  const silent = setup({ preparedNetwork: "" });
  const none = await runOnboarding(silent.deps(), newMemory());
  assert.match(none.message, /prepared for a network it did not name/);
  assert.equal(silent.signatures().length, 0);
});

test("the desk changes network while the flow runs: the flow stops before anything more is sent", async () => {
  const t = setup();
  const { post } = t.deps();
  // the header is switched while the agent key is being made
  const switching = async (path, body) => {
    const answer = await post(path, body);
    if (path === "/api/onboarding/agent") t.core.network = "mainnet";
    return answer;
  };
  const result = await runOnboarding(t.deps({ post: switching }), newMemory());
  assert.equal(result.ok, false);
  assert.equal(result.step, "approveAgent");
  assert.match(result.message, /switched from TESTNET to MAINNET while this ran\. Nothing more was signed/);
  assert.equal(t.signatures().length, 0);
  assert.ok(!t.paths().includes("/api/onboarding/typed-data"));
});

test("what is done already is skipped: a desk that is set up asks the wallet nothing and sends nothing", async () => {
  const t = setup({ hello: { account: WALLET, account_role: { kind: "master" }, agent: AGENT, agent_approved: true, builder: { active: true, approved_tenths: 5, max_fee_bps: 0.5 } } });
  const result = await runOnboarding(t.deps(), newMemory());
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(t.paths(), []);
  assert.equal(t.signatures().length, 0);
  assert.deepEqual(t.states(), { connect: "done", account: "skipped", agent: "skipped", approveAgent: "skipped", approveFee: "skipped", confirm: "done" });
});

test("a build without a builder fee signs the agent only", async () => {
  const t = setup({ hello: { builder: { active: false, approved_tenths: null, max_fee_bps: 0 } } });
  const result = await runOnboarding(t.deps(), newMemory());
  assert.deepEqual(result, { ok: true });
  assert.equal(t.signatures().length, 1);
  assert.deepEqual(t.states(), { connect: "done", account: "done", agent: "done", approveAgent: "done", approveFee: "skipped", confirm: "done" });
  assert.equal(t.log.progress.at(-1).find((step) => step.id === "approveFee").detail, "not needed in this build");
});

test("a fee approved at a lower rate than the desk charges is signed again", async () => {
  const t = setup({ hello: { account: WALLET, account_role: { kind: "master" }, agent: AGENT, agent_approved: true, builder: { active: true, approved_tenths: 2, max_fee_bps: 0.5 } } });
  assert.equal(feeApproved(t.core.builder), false);
  const result = await runOnboarding(t.deps(), newMemory());
  assert.deepEqual(result, { ok: true });
  assert.equal(t.signatures().length, 1);
  assert.equal(t.log.posts.find((p) => p.path === "/api/onboarding/typed-data").body.kind, "approveBuilderFee");
});

test("Hyperliquid does not show the approvals in time: the flow fails at the last step, a retry only checks again", async () => {
  const t = setup({ lagMs: 25_000 });
  const memory = newMemory();
  const first = await runOnboarding(t.deps(), memory);
  assert.equal(first.ok, false);
  assert.equal(first.step, "confirm");
  assert.match(first.message, /has not shown the approvals within 20 s \(agent: not approved; builder fee: not checked yet\)/);
  assert.match(first.message, /signed and sent: press Retry/);
  assert.equal(t.signatures().length, 2);
  assert.deepEqual(t.states(), { connect: "done", account: "done", agent: "done", approveAgent: "done", approveFee: "done", confirm: "failed" });
  const before = t.paths().length;
  const second = await runOnboarding(t.deps(), memory);
  assert.deepEqual(second, { ok: true });
  assert.equal(t.paths().length, before, "the retry only looked at the desk");
  assert.equal(t.signatures().length, 2, "nothing was signed again");
  assert.deepEqual(t.states(), { connect: "done", account: "skipped", agent: "skipped", approveAgent: "skipped", approveFee: "skipped", confirm: "done" });
});

test("the wait for Hyperliquid is polled and ends as soon as both approvals show", async () => {
  const t = setup({ lagMs: 7_000 });
  const started = t.tick(0);
  const result = await runOnboarding(t.deps(), newMemory());
  assert.deepEqual(result, { ok: true });
  // the fee is signed 4 s in (the desk was still checking it), so it shows at 11 s: not at the 20 s limit
  const waited = t.tick(0) - started;
  assert.ok(waited >= 11_000 && waited < 12_000, `waited ${waited} ms`);
  assert.equal(t.signatures().length, 2);
});

test("no wallet in the page: the first step fails and nothing reaches the core", async () => {
  const t = setup({ withWallet: false });
  const result = await runOnboarding(t.deps(), newMemory());
  assert.equal(result.ok, false);
  assert.equal(result.step, "connect");
  assert.match(result.message, /No browser wallet found/);
  assert.deepEqual(t.paths(), []);
});

test("a locked wallet that returns no account is told to unlock it", async () => {
  const t = setup();
  const ethereum = { request: async () => [] };
  const result = await runOnboarding(t.deps({ ethereum }), newMemory());
  assert.equal(result.step, "connect");
  assert.match(result.message, /The wallet returned no account\. Unlock it/);
});

test("the wallet's connection prompt declined: the step names the reason", async () => {
  const t = setup();
  const ethereum = {
    request: async () => {
      throw { code: 4001, message: "User rejected the request." };
    },
  };
  const result = await runOnboarding(t.deps({ ethereum }), newMemory());
  assert.equal(result.step, "connect");
  assert.match(result.message, /declined in the wallet/);
});

test("an account the desk cannot trade stops the flow with Hyperliquid's reason", async () => {
  const t = setup({ hello: { account: WALLET, account_role: { kind: "unsupported", reason: "this address is a vault" } } });
  const result = await runOnboarding(t.deps(), newMemory());
  assert.equal(result.step, "account");
  assert.match(result.message, /cannot be traded: this address is a vault/);
  assert.equal(t.signatures().length, 0);
});

test("a role still being checked is waited for, then the right account signs", async () => {
  const t = setup({ hello: { account: WALLET, account_role: { kind: "unknown" }, agent: AGENT, agent_approved: true, builder: { active: false, approved_tenths: null, max_fee_bps: 0 } } });
  let reads = 0;
  const result = await runOnboarding(
    t.deps({
      hello: () => {
        reads += 1;
        if (reads > 3) t.core.account_role = { kind: "master" };
        return t.core;
      },
    }),
    newMemory(),
  );
  assert.deepEqual(result, { ok: true });
  assert.ok(reads > 3);
  // a role that never resolves and a wallet on another address: told to retry, nothing signed
  const stuck = setup({ hello: { account: WALLET, account_role: { kind: "unknown" } }, wallet: OTHER });
  const refused = await runOnboarding(stuck.deps({ settleMs: 1_000 }), newMemory());
  assert.equal(refused.step, "account");
  assert.match(refused.message, /has not confirmed what kind of account/);
  assert.equal(stuck.signatures().length, 0);
});

test("the memory starts over on another network, and the approvals start over when another account signs", async () => {
  const t = setup({ lagMs: 60_000 });
  const memory = newMemory();
  await runOnboarding(t.deps({ waitMs: 1_000 }), memory);
  assert.deepEqual([memory.network, memory.signer, memory.agent, memory.agentApproved, memory.feeApproved], ["testnet", WALLET, true, true, true]);
  // another network: nothing is remembered
  const other = setup();
  other.core.network = "mainnet";
  await runOnboarding(other.deps({ network: "mainnet" }), memory);
  assert.equal(other.signatures().length, 2, "everything is signed again on the other network");
  // the same network, another signer: the approvals are not carried over
  const again = setup({ hello: { account: OTHER, account_role: { kind: "master" }, agent: AGENT, agent_approved: false }, wallet: OTHER });
  const kept = { ...newMemory(), network: "testnet", signer: WALLET, agent: true, agentApproved: true, feeApproved: true };
  await runOnboarding(again.deps(), kept);
  assert.equal(again.signatures().length, 2);
  assert.equal(kept.signer, OTHER);
});

test("no step starts once nobody is looking: the flow stops between steps", async () => {
  const t = setup();
  let stop = false;
  const result = await runOnboarding(
    t.deps({
      stopped: () => stop,
      progress: (steps) => {
        t.log.progress.push(steps);
        if (steps.find((step) => step.id === "connect").status === "done") stop = true;
      },
    }),
    newMemory(),
  );
  assert.equal(result.ok, false);
  assert.equal(result.step, "account");
  assert.deepEqual(t.paths(), []);
});

test("the approval buttons of the manual steps share the flow's signing: same checks, and the signer goes to the core", async () => {
  const t = setup({ hello: { account: WALLET, account_role: { kind: "master" }, agent: AGENT, agent_approved: false } });
  const { ethereum, post } = t.deps();
  await approveWithWallet({ ethereum, post }, "approveAgent", WALLET, "testnet");
  assert.equal(t.log.posts[0].body.signer, WALLET);
  assert.deepEqual(t.paths(), ["/api/onboarding/typed-data", "/api/onboarding/submit"]);
  await assert.rejects(approveWithWallet({ ethereum, post }, "approveAgent", OTHER, "testnet"), /The wallet is on 0x8c96\.\.\.7f1d, but this approval must be signed by 0x1111\.\.\.1111\. Switch account in the wallet\./);
  await assert.rejects(approveWithWallet({ ethereum: undefined, post }, "approveAgent", WALLET, "testnet"), /No browser wallet found/);
  const mismatch = setup({ preparedNetwork: "mainnet" });
  const m = mismatch.deps();
  await assert.rejects(approveWithWallet({ ethereum: m.ethereum, post: m.post }, "approveAgent", null, "testnet"), /Network mismatch/);
  assert.equal(mismatch.signatures().length, 0);
});

test("the desk's own window asks the desk for a one-time wallet page in the browser, once, and says where to continue", async () => {
  const asked = [];
  const answer = await openWalletPage(async (path, body) => {
    asked.push([path, body]);
    return { opened: true, expires_s: 600, page: "/connect-wallet" };
  });
  assert.deepEqual(asked, [["/api/onboarding/connect-link", {}]]);
  assert.deepEqual(answer, { opened: true, expires_s: 600, page: "/connect-wallet" });
  assert.equal(walletPageNotice(answer), "Continue in your browser: KERF opened the wallet page there (the link works once, for 10 minutes)");
  assert.equal(walletPageNotice({ expires_s: 60 }), "Continue in your browser: KERF opened the wallet page there (the link works once, for 1 minute)");
  assert.match(walletPageNotice({ expires_s: 5 }), /for 1 minute\)$/, "never zero minutes");
});

test("when the desk cannot open the wallet page, the window says it has no wallet and why", async () => {
  await assert.rejects(
    openWalletPage(async () => {
      throw new Error("KERF is shutting down: nothing new starts");
    }),
    (error) => {
      const [first, ...rest] = error.message.split("\n");
      assert.equal(first, NATIVE_NO_WALLET);
      assert.match(rest.join("\n"), /KERF is shutting down/);
      return true;
    },
  );
  assert.match(NATIVE_NO_WALLET, /^The desk's own window has no wallet extension, and KERF could not open the wallet page in your browser/);
  assert.equal(NO_WALLET_IN_BROWSER, "No wallet extension found in this browser: install MetaMask or Rabby, or paste the agent address at app.hyperliquid.xyz/API");
});

test("v1.2.1: the wizard asks the core for the link to copy (open: false), asks it to open the page (open: true), and reads the approvals now", async () => {
  const asked = [];
  const post = async (path, body) => {
    asked.push([path, body]);
    if (path === "/api/onboarding/check") return { account: "0xabc", agent: "0xdef", agent_approved: true, fee_approved: false };
    return { opened: body.open !== false, expires_s: 600, page: "/connect-wallet", ...(body.open === false ? { url: "http://127.0.0.1:8787/connect-wallet?token=t" } : {}) };
  };
  assert.deepEqual(await openWalletPage(post, { open: true }), { opened: true, expires_s: 600, page: "/connect-wallet" });
  assert.deepEqual(await walletLink(post), { opened: false, expires_s: 600, page: "/connect-wallet", url: "http://127.0.0.1:8787/connect-wallet?token=t" });
  assert.deepEqual(await checkApprovals(post), { account: "0xabc", agent: "0xdef", agent_approved: true, fee_approved: false });
  assert.deepEqual(asked, [
    ["/api/onboarding/connect-link", { open: true }],
    ["/api/onboarding/connect-link", { open: false }],
    ["/api/onboarding/check", {}],
  ]);
  // a link that could not be made says so first, and the core's reason after it
  await assert.rejects(
    walletLink(async () => {
      throw new Error("KERF is shutting down: nothing new starts");
    }),
    (error) => {
      const [first, ...rest] = error.message.split("\n");
      assert.equal(first, LINK_NOT_MADE);
      assert.match(rest.join("\n"), /KERF is shutting down/);
      return true;
    },
  );
});
