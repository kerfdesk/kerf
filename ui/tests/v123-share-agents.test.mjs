// Share mode and the names agents gave themselves, with no browser (the page half is v123-share-agents-visual.test.mjs). An agent's name (an MCP client, the
// source of a proposal) is hidden like an account's name; with "Show agent names in share mode" it is shown, but never as it came: it is whatever the
// agent chose, so an address or a key inside it is written as dots and a long one is cut. The setting never unmasks an address, the name of an account or
// the label of a wallet, and a name that is one of those stays hidden. Off is exactly what the desk did before the setting.

import assert from "node:assert/strict";
import test from "node:test";
import { AGENT_NAME_MAX, AGENT_SOURCES, MASK, MASK_ADDRESS, agentTerms, agentsFromSearch, hasAddress, hideIdentity, identityTerms, sanitizeAgentName, setIdentityTerms, setShare, share, shareCell, withShareParam } from "../src/shareMode.ts";
import { agentTermsOf, forgetAgentNames, namesOfQueue, rememberAgentNames, termsOf } from "../src/shareTerms.ts";

const ADDRESS = "0x7a3f91c2d84e5b60a1f93c7d2e48b5a06c1d9e37";
const HASH = "c41e07b93d5a82f6014be9d7a3c8f21e5d60b9a4";
const KEY64 = "9f2a6c1d8e4b7a30c5d19e8f6b2a4d7c1e9f3b5a8d6c0e2f4a7b9d1c3e5f8a60";

const reset = () => {
  for (const source of ["core", "mcp", "agents", "proposals", "answers", "theme"]) setIdentityTerms([], source);
  setShare({ on: false, amounts: true, corner: false, agents: false });
};

test("the setting is off at the start, and the agents' names are among the terms the page knows by their own sources", () => {
  reset();
  assert.equal(shareCell.get().agents, false, "off by default");
  assert.deepEqual([...AGENT_SOURCES].sort(), ["agents", "mcp", "proposals"]);
  setIdentityTerms(["Desk Agent Alpha"], "mcp");
  setIdentityTerms(["Alice Private Desk"]);
  assert.deepEqual([...agentTerms()], ["Desk Agent Alpha"], "the agents' names apart from the person's");
  assert.deepEqual([...identityTerms()].sort(), ["Alice Private Desk", "Desk Agent Alpha"]);
  reset();
});

test("both positions of the switch: off, an agent's name is dots like an account's; on, the agent's name stays and nothing else of the person's does", () => {
  reset();
  setIdentityTerms(["Desk Agent Alpha", "mcp:research-agent"], "mcp");
  setIdentityTerms(["momentum-bot"], "proposals");
  setIdentityTerms(["research-bot-7"], "agents");
  setIdentityTerms(["Alice Private Desk", "Nick Hidden Whale", "C:\\Users\\jdoe\\AppData\\Roaming\\kerf"]);
  setShare({ on: true });
  const line = `Desk Agent Alpha proposed BUY for Alice Private Desk from mcp:research-agent, momentum-bot and research-bot-7; whale Nick Hidden Whale at ${ADDRESS} in C:\\Users\\jdoe\\AppData\\Roaming\\kerf\\kerf.toml`;
  // off: today's behaviour, every term is dots
  assert.equal(shareCell.get().agents, false);
  assert.equal(hideIdentity(line), `${MASK} proposed BUY for ${MASK} from ${MASK}, ${MASK} and ${MASK}; whale ${MASK} at ${MASK_ADDRESS} in ${MASK}`);
  // on: the agents' names are shown, the rest is as hidden as it was
  setShare({ agents: true });
  assert.equal(hideIdentity(line), `Desk Agent Alpha proposed BUY for ${MASK} from mcp:research-agent, momentum-bot and research-bot-7; whale ${MASK} at ${MASK_ADDRESS} in ${MASK}`);
  // and back off
  setShare({ agents: false });
  assert.equal(hideIdentity(line), `${MASK} proposed BUY for ${MASK} from ${MASK}, ${MASK} and ${MASK}; whale ${MASK} at ${MASK_ADDRESS} in ${MASK}`);
  assert.equal(share.agent("Desk Agent Alpha"), MASK, "share.agent is the dots while the names are hidden");
  setShare({ agents: true });
  assert.equal(share.agent("Desk Agent Alpha"), "Desk Agent Alpha");
  setShare({ on: false });
  assert.equal(share.agent("Desk Agent Alpha"), "Desk Agent Alpha", "no share mode: the name as it is");
  assert.equal(hideIdentity("x"), "x");
  reset();
});

test("a name that contains an address or a key never shows it, in either position", () => {
  reset();
  const names = [`scout ${ADDRESS}`, `${ADDRESS}`, `bot-${HASH}-x`, `agent ${KEY64}`, `0x1234abcd tool`, `trader at 0x${HASH.slice(0, 12)}`];
  setIdentityTerms(names, "mcp");
  setShare({ on: true });
  for (const agents of [false, true]) {
    setShare({ agents });
    for (const name of names) {
      const shown = hideIdentity(`from ${name} now`);
      assert.equal(hasAddress(shown), false, `${agents ? "on" : "off"}: ${shown}`);
      assert.ok(!shown.includes(ADDRESS) && !shown.includes(HASH) && !shown.includes(KEY64), shown);
    }
  }
  // off: the whole name is dots, not what is left of it once the address net has taken its address out (the net would leave "scout" standing)
  setShare({ agents: false });
  for (const name of names) assert.equal(hideIdentity(`from ${name} now`), `from ${MASK} now`, name);
  // the card writes a long name cut in the middle of its address: it is found as the card wrote it
  setIdentityTerms([`scout-${ADDRESS.slice(0, 34)}…`], "proposals");
  assert.equal(hideIdentity(`mcp:scout-${ADDRESS.slice(0, 34)}…`), `mcp:${MASK}`);
  setIdentityTerms(names, "mcp");
  setShare({ agents: true });
  assert.equal(hideIdentity(`from scout ${ADDRESS} now`), `from scout ${MASK_ADDRESS} now`, "the rest of the name stays");
  assert.equal(hideIdentity(`mcp:scout-${ADDRESS.slice(0, 34)}…`), `mcp:scout-${MASK_ADDRESS}…`);
  assert.equal(hideIdentity(`agent ${KEY64}`), `agent ${MASK_ADDRESS}`);
  reset();
});

test("what an agent called itself is cleaned: controls and direction marks out, an address, a path or a key written as dots, a long name cut", () => {
  assert.equal(sanitizeAgentName("research-agent"), "research-agent");
  assert.equal(sanitizeAgentName("  desk \t agent\n 2  "), "desk agent 2");
  assert.equal(sanitizeAgentName("bot\u0000\u0007\u200f\u202ename"), "botname", "control and direction characters are removed");
  assert.equal(sanitizeAgentName(`scout ${ADDRESS}`), `scout ${MASK_ADDRESS}`);
  assert.equal(sanitizeAgentName(`h ${HASH}`), `h ${MASK_ADDRESS}`);
  assert.equal(sanitizeAgentName("path C:\\Users\\jdoe\\keys"), `path ${MASK}`);
  // a run of 24 or more letters, digits and token marks with both a letter and a digit is a key or a token
  assert.equal(sanitizeAgentName("sk_live_9fA3kQ7xLm2PzR8vNc4TbWy"), MASK);
  assert.equal(sanitizeAgentName("deploy aB3dE6gH9jK2mN5pQ8sT1vX4zC7 now"), `deploy ${MASK} now`);
  assert.equal(sanitizeAgentName("a-name-of-twenty-six-letters"), "a-name-of-twenty-six-letters", "a long run of letters alone is a name");
  assert.equal(sanitizeAgentName("0123456789012345678901234567"), "0123456789012345678901234567", "and so is a run of digits alone (it is shorter than an address)");
  // the cut
  const long = "momentum-research-agent-with-a-very-long-name";
  const cut = sanitizeAgentName(long);
  assert.equal(Array.from(cut).length, AGENT_NAME_MAX);
  assert.equal(cut, `${long.slice(0, AGENT_NAME_MAX - 1)}…`);
  assert.equal(sanitizeAgentName("é".repeat(40)).length, AGENT_NAME_MAX, "by characters, not bytes");
  assert.equal(Array.from(sanitizeAgentName("😀".repeat(40))).length, AGENT_NAME_MAX, "a character outside the plane is one");
  assert.equal(sanitizeAgentName("x".repeat(AGENT_NAME_MAX)), "x".repeat(AGENT_NAME_MAX), "exactly the limit stays whole");
  // running it on its own output changes nothing, whatever came in
  for (const name of [long, `scout ${ADDRESS} ${long}`, "sk_live_9fA3kQ7xLm2PzR8vNc4TbWy", "  é  ", "😀".repeat(40), `${KEY64}${long}`]) {
    const once = sanitizeAgentName(name);
    assert.equal(sanitizeAgentName(once), once, name);
  }
});

test("a name that is also an account's name, a wallet's label or a path stays hidden with the setting on", () => {
  reset();
  setShare({ on: true, agents: true });
  setIdentityTerms(["Alice Private Desk", "Nick Hidden Whale"]);
  // an agent that calls itself by the person's account name, or by the label of a wallet they watch
  setIdentityTerms(["Alice Private Desk", "Nick Hidden Whale", "momentum-bot"], "mcp");
  assert.equal(hideIdentity("hello Alice Private Desk and Nick Hidden Whale and momentum-bot"), `hello ${MASK} and ${MASK} and momentum-bot`);
  // an agent whose name carries the account's name inside it: the account's part is dots
  setIdentityTerms(["Alice Private Desk helper", "Alice Private Desk", "momentum-bot"], "mcp");
  assert.equal(hideIdentity("Alice Private Desk helper runs"), `${MASK} helper runs`);
  reset();
});

test("an account's address is dots whatever the setting says, in a name, beside one and on its own", () => {
  reset();
  setIdentityTerms(["desk-agent"], "proposals");
  setShare({ on: true });
  for (const agents of [false, true]) {
    setShare({ agents });
    assert.equal(hideIdentity(`desk-agent traded ${ADDRESS}`), `${agents ? "desk-agent" : MASK} traded ${MASK_ADDRESS}`);
    assert.equal(share.address(ADDRESS), MASK_ADDRESS);
    assert.equal(share.identity(`account ${ADDRESS}`), `account ${MASK_ADDRESS}`);
    assert.equal(share.name("Alice"), MASK, "the name of an account is dots");
  }
  reset();
});

test("the proposals' names are an agent source of their own, and the person's terms no longer carry them", () => {
  const snapshot = {
    hello: { config_path: "C:\\Users\\jdoe\\AppData\\Roaming\\kerf\\kerf.toml", accounts: [{ name: "Alice Private Desk", address: ADDRESS }] },
    state: { proposals: { pending: [{ label: "mcp:desk-agent", client: "desk-agent" }], finished: [{ label: "", client: "second-agent" }, { label: "ab", client: "x" }] } },
    desks: null,
  };
  assert.deepEqual([...new Set(agentTermsOf(snapshot))].sort(), ["ab", "desk-agent", "mcp:desk-agent", "second-agent", "x"].sort());
  // a name longer than the card writes is found as the card writes it: its first 39 characters and an ellipsis (a name the card cuts was shown in the clear before)
  const long = "momentum-research-agent-with-a-very-long-name-v2";
  const cut = agentTermsOf({ state: { proposals: { pending: [{ label: "", client: long }], finished: [] } } });
  assert.ok(cut.includes(long));
  assert.ok(cut.includes(`${long.slice(0, 39)}…`), "the card's cut of the client");
  setShare({ on: true, agents: false });
  setIdentityTerms(cut, "proposals");
  assert.equal(hideIdentity(`from mcp:${long.slice(0, 39)}… now`), `from mcp:${MASK} now`, "hidden by the cut name, not only by the whole one");
  reset();
  assert.ok(!termsOf(snapshot).some((term) => /agent/.test(term)), "an agent's name is not a term of the person's");
  assert.ok(termsOf(snapshot).includes("Alice Private Desk"));
  assert.deepEqual(agentTermsOf(null), []);
  assert.deepEqual(agentTermsOf({ state: null }), []);
});

test("the agents' names stay terms after the desk's push has dropped them: the PROPOSALS tab and the log show more than the push carries", () => {
  forgetAgentNames();
  try {
    // the push carries the newest decided proposals; the route's answer the tab lists is longer, and a name stays a term while share mode is on
    const push = { pending: [], finished: [{ label: "mcp:newest-agent", client: "newest-agent" }], looks: { pending: [], finished: [{ label: "mcp:look-agent", client: "look-agent" }] } };
    const route = { pending: [], finished: [{ label: "mcp:newest-agent", client: "newest-agent" }, { label: "mcp:ancient-agent", client: "ancient-agent" }] };
    assert.deepEqual([...new Set(namesOfQueue(route))].sort(), ["ancient-agent", "mcp:ancient-agent", "mcp:newest-agent", "newest-agent"], "a route's answer is read as a push is");
    setIdentityTerms(rememberAgentNames(push), "proposals");
    setShare({ on: true, agents: false });
    assert.equal(hideIdentity("by mcp:ancient-agent now"), "by mcp:ancient-agent now", "not known yet");
    // the longer answer comes in, then the next push has none of the old names
    setIdentityTerms(rememberAgentNames(route), "proposals");
    setIdentityTerms(rememberAgentNames({ pending: [], finished: [] }), "proposals");
    assert.equal(hideIdentity("by mcp:ancient-agent now, mcp:look-agent and newest-agent"), `by ${MASK} now, ${MASK} and ${MASK}`, "every name read so far is hidden, whatever the last push carried");
    setShare({ agents: true });
    assert.equal(hideIdentity("by mcp:ancient-agent now"), "by mcp:ancient-agent now", "and shown cleaned with the setting");
    // share mode off: nothing is held
    forgetAgentNames();
    setIdentityTerms(rememberAgentNames(null), "proposals");
    assert.deepEqual([...identityTerms()], []);
    // bounded: a long session of ever new names keeps the newest
    for (let i = 0; i < 1000; i += 1) rememberAgentNames({ finished: [{ label: `mcp:agent-number-${i}`, client: `agent-number-${i}` }] });
    const held = rememberAgentNames(null);
    assert.ok(held.length <= 1500 && held.includes("agent-number-999") && !held.includes("agent-number-0"), `held ${held.length}`);
  } finally {
    forgetAgentNames();
    reset();
  }
});

test("the setting travels to a pop-out in its address and is read from one", () => {
  reset();
  setShare({ on: true, agents: true, corner: true });
  assert.equal(withShareParam("http://127.0.0.1:8787/?pop=chart"), "http://127.0.0.1:8787/?pop=chart&share=1&corner=1&agents=1");
  setShare({ agents: false });
  assert.equal(withShareParam("http://127.0.0.1:8787/"), "http://127.0.0.1:8787/?share=1&corner=1");
  assert.equal(agentsFromSearch("?share=1&agents=1"), true);
  assert.equal(agentsFromSearch("?share=1"), false);
  assert.equal(agentsFromSearch("?agents=yes"), false);
  reset();
});
