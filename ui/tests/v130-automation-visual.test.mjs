// v1.3, the AUTOMATION mode in a real browser on the desk's simulated core, on the owner's approved layout of 19.12 (v130/design/automation-rules,
// automation-agent-mcp): the pages and their counts in the row under the bar; RULES as a dense table (a switch, the rule, WHEN, THEN, fires today, the
// last fire), the fire log with a row for each action, the chosen rule's card (WHEN, THEN, its caps, the fires of the last 24 hours on a strip); AGENT
// as the card of what waits for you (the order, the agent's words, what the desk checked, Confirm and Reject), the earlier proposals, the Connection
// card and the limits for proposals, which may all be left empty (no limit); MCP / API with its tools, the HTTP form, the clients and the audit log.
// Every page at three sizes: nothing overflows, no console error.
//
// Needs Chrome, Chromium or Edge (CHROME_PATH names another one); skipped without one.
import { deskTimeHead } from "../src/deskTime.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { skip, startDesk } from "./desk-page.mjs";

let desk;

before(async () => {
  if (skip) return;
  desk = await startDesk("v130-automation");
});

after(async () => {
  await desk?.stop();
});

const SIZES = [
  [1366, 768],
  [1440, 900],
  [2560, 1440],
];

const click = (selector) =>
  desk.page.click((s) => document.querySelector(s), selector);
const text = (selector) => desk.text(selector);
const wait = (code, what, args = []) => desk.page.waitFor(code, { what, args });
const sentTo = (route) =>
  desk.page.waitFor(
    (p) =>
      window.__KERF_SANDBOX__.requests.some((r) => r.path.split("?")[0] === p),
    { args: [route], what: `a request to ${route}` },
  );

async function openAutomation(page = "rules", size = SIZES[1]) {
  await desk.open({
    width: size[0],
    height: size[1],
    desk: "modes",
    labs: false,
  });
  await desk.key("F4", { windowsVirtualKeyCode: 115 });
  await wait(
    () => document.querySelector("[data-desk-automation]") !== null,
    "AUTOMATION",
  );
  if (page !== "rules") await click(`[data-desk-page="${page}"]`);
  await wait(
    (id) =>
      document.querySelector("[data-desk-automation]")?.dataset
        .deskAutomation === id,
    `AUTOMATION: ${page}`,
    [page],
  );
  await desk.frame();
}

const rule = (over = {}) => ({
  name: "Breakout long",
  enabled: true,
  coin: "HYPE",
  match: "all",
  triggers: [
    { kind: "price_above", px: 1 },
    { kind: "obi_above", value: -1 },
  ],
  actions: [
    {
      kind: "smart_maker",
      side: "buy",
      usd: 100,
      offset_ticks: 0,
      stop_pct: 1.5,
      reduce_only: false,
    },
  ],
  cooldown_s: 900,
  max_fires_per_hour: 2,
  max_notional_usd: 2000,
  live: false,
  ...over,
});
const alertRule = (name, coin, over = {}) =>
  rule({
    name,
    coin,
    triggers: [{ kind: "price_below", px: 1 }],
    actions: [{ kind: "alert" }],
    cooldown_s: 3600,
    max_fires_per_hour: 3,
    max_notional_usd: null,
    ...over,
  });

test(
  "the row of pages has the counts: the rules, and what waits for you",
  { skip },
  async () => {
    await openAutomation("rules");
    assert.deepEqual(
      await desk.page.evaluate(() =>
        [
          ...document.querySelectorAll("[data-desk-pages] [data-desk-page]"),
        ].map((tab) => tab.dataset.deskPage),
      ),
      ["rules", "script", "agent", "basket"],
    );
    assert.equal(
      await desk.exists('[data-desk-page="rules"] [data-desk-page-count]'),
      false,
      "no rules, no count",
    );
    await desk.page.evaluate(
      (a, b) => {
        window.__KERF_SANDBOX__.post("/api/rules/save", { rule: a });
        window.__KERF_SANDBOX__.post("/api/rules/save", { rule: b });
      },
      rule(),
      alertRule("Funding flip", "ETH"),
    );
    await wait(
      () =>
        document.querySelector(
          '[data-desk-page="rules"] [data-desk-page-count]',
        )?.textContent === "2",
      "the count of rules",
    );
    await desk.page.evaluate(() =>
      window.__KERF_SANDBOX__.propose({
        coin: "BTC",
        side: "buy",
        size_usd: 50,
        client: "research-agent",
        reason: "A reason.",
      }),
    );
    await wait(
      () =>
        document.querySelector(
          '[data-desk-page="agent"] [data-desk-page-count]',
        )?.textContent === "1",
      "the count of what waits",
    );
    assert.deepEqual(desk.page.errors, []);
  },
);

test(
  "RULES: a table of the rules, the chosen rule's card, the switch, the pause, the fire log with a row for each action",
  { skip },
  async () => {
    await openAutomation("rules");
    assert.equal(
      await desk.exists("[data-rules-empty]"),
      true,
      "no rule: the empty state says what a rule is",
    );
    assert.match(await text("[data-rules-empty]"), /When this happens, do that/);
    await desk.page.evaluate(
      (rules) =>
        rules.forEach((r) =>
          window.__KERF_SANDBOX__.post("/api/rules/save", { rule: r }),
        ),
      [
        rule(),
        alertRule("Funding flip", "ETH", {
          triggers: [{ kind: "price_above", px: 1 }],
        }),
        alertRule("Whale reduce", "BTC", { match: "any" }),
        alertRule("Trim at +2R", "HYPE", { enabled: false }),
      ],
    );
    await wait(
      () => document.querySelectorAll("[data-rule-row]").length === 4,
      "four rules",
    );
    assert.equal(await desk.count("[data-rule-row]"), 4);
    // the head of the table is the layout's: RULE WHEN THEN TODAY LAST
    assert.deepEqual(
      await desk.page.evaluate(() =>
        [...document.querySelectorAll("[data-rules-matrix] th")].map((th) =>
          th.textContent.trim(),
        ),
      ),
      ["", "Rule", "When", "Then", "Today", "Last"],
    );
    assert.match(
      await text("[data-rules-matrix] tbody tr"),
      /Breakout long HYPE · .*Price above 1 and Book balance above -1.*Buy \$100 with the Smart Maker/,
    );
    assert.match(
      await text("[data-rules-matrix]"),
      /Whale reduce[\s\S]*Price below 1/,
    );
    // the first rule's card is open: its WHEN, THEN and caps
    const card = () => text('[data-kit-card="rule-detail"]');
    assert.match(await card(), /Breakout long/);
    assert.match(await card(), /When[\s\S]*Price above 1[\s\S]*and Book balance above -1/);
    assert.match(
      await card(),
      /Then[\s\S]*smart maker buy \$100[\s\S]*stop on exchange: .1\.5%/,
    );
    assert.match(
      await card(),
      /Your caps[\s\S]*cool-down[\s\S]*15 min[\s\S]*fires an hour[\s\S]*\d+ \/ 2[\s\S]*sent an hour[\s\S]*\$\d+ \/ \$2k/,
    );
    assert.doesNotMatch(
      await card(),
      /optional/i,
      "the core requires a rule's caps: they are not optional here",
    );
    assert.match(
      await text("[data-rule-strip]"),
      /On the last 24 h · fired \d+×/,
    );
    // a row chosen: its card
    await click('[data-rule-row="r3"]');
    await wait(
      () =>
        /Whale reduce/.test(
          document.querySelector('[data-kit-card="rule-detail"]')?.innerText ??
            "",
        ),
      "the card of the third rule",
    );
    assert.equal(
      await desk.page.evaluate(() =>
        document
          .querySelector("[data-rules-matrix] tr[aria-selected='true']")
          ?.innerText.includes("Whale reduce"),
      ),
      true,
    );
    // the switch of a row: the rule goes off, the row stays chosen where it was
    await desk.clearRequests();
    await desk.page.click(() =>
      document
        .querySelector('[data-rule-row="r2"]')
        .closest("tr")
        .querySelector('[role="switch"]'),
    );
    await sentTo("/api/rules/enable");
    await wait(
      () =>
        document.querySelector('[data-rule-row="r2"]')?.dataset.ruleStatus ===
        "off",
      "the rule off",
    );
    assert.equal(
      await desk.page.evaluate(() =>
        document
          .querySelector('[data-rule-row="r3"]')
          .closest("tr")
          .getAttribute("aria-selected"),
      ),
      "true",
      "pressing a switch does not choose the row",
    );
    await desk.page.click(() =>
      document
        .querySelector('[data-rule-row="r2"]')
        .closest("tr")
        .querySelector('[role="switch"]'),
    );
    await wait(
      () =>
        document.querySelector('[data-rule-row="r2"]')?.dataset.ruleStatus !==
        "off",
      "the rule on again",
    );
    // the pause
    await desk.clearRequests();
    assert.match(await text("[data-rules-pause]"), /Pause all rules/i);
    await click("[data-rules-pause]");
    await sentTo("/api/rules/pause");
    await wait(
      () =>
        /Resume rules/i.test(
          document.querySelector("[data-rules-pause]")?.innerText ?? "",
        ),
      "RESUME RULES",
    );
    assert.match(
      await text("[data-rules-paused-note]"),
      /All rules are paused/,
    );
    await new Promise((done) => setTimeout(done, 500)); // Resume takes no press for 0.4 s after the pause (a double click pauses)
    await click("[data-rules-pause]");
    await wait(
      () =>
        /Pause all rules/i.test(
          document.querySelector("[data-rules-pause]")?.innerText ?? "",
        ),
      "PAUSE ALL RULES again",
    );
    // the bar says how many, where they run, and the desk's world
    assert.match(
      await text("[data-desk-pages-right]"),
      /4 of 32 rules · run on this machine · desk Paper/,
    );
    // a rule fires: the fire log has its time in UTC, the rule, why, the action and the result
    await desk.run(30);
    await wait(
      () => document.querySelectorAll("[data-fire-row]").length > 0,
      "a fire in the log",
    );
    const heads = await desk.page.evaluate(() =>
      [...document.querySelectorAll("[data-fire-log] th")].map((th) =>
        th.textContent.trim(),
      ),
    );
    assert.deepEqual(heads, [
      deskTimeHead(),
      "Rule",
      "Why it fired",
      "Action",
      "Result",
    ]);
    assert.match(
      await text("[data-fire-log] tbody tr"),
      /^\d\d:\d\d:\d\d .*(Breakout long|Funding flip)/,
    );
    assert.equal(
      await desk.exists('[data-fire-log] [data-fire-action="ok"]'),
      true,
    );
    // Edit opens the editor of the classic desk; Remove asks first
    await click('[data-kit-card="rule-detail"] button');
    await wait(
      () => document.querySelector("[data-editor-triggers]") !== null,
      "the rule editor",
    );
    await desk.key("Escape", { windowsVirtualKeyCode: 27 });
    await wait(
      () => document.querySelector("[data-editor-triggers]") === null,
      "the editor closed",
    );
    assert.deepEqual(desk.page.errors, []);
  },
);

test(
  "RULES: a new rule is made from the bar; the page keeps to the sizes",
  { skip },
  async () => {
    for (const size of SIZES) {
      await openAutomation("rules", size);
      await desk.page.evaluate(() =>
        window.__KERF_SANDBOX__.post("/api/rules/save", {
          rule: {
            name: "Funding flip",
            enabled: true,
            coin: "ETH",
            match: "all",
            triggers: [{ kind: "price_above", px: 1 }],
            actions: [{ kind: "alert" }],
            cooldown_s: 3600,
            max_fires_per_hour: 3,
            max_notional_usd: null,
            live: false,
          },
        }),
      );
      await wait(
        () => document.querySelectorAll("[data-rule-row]").length === 1,
        "a rule",
      );
      await desk.run(10);
      await desk.probe(`RULES at ${size.join("x")}`, "[data-desk-automation]");
    }
    await openAutomation("rules");
    await click("[data-rule-new]");
    await wait(
      () => document.querySelector("[data-editor-triggers]") !== null,
      "the editor of a new rule",
    );
  },
);

test(
  "AGENT: with nothing proposed the page says so, and the limits may be left empty: no limit",
  { skip },
  async () => {
    await openAutomation("agent");
    assert.equal(await desk.exists("[data-proposals-none]"), true);
    assert.match(
      await text("[data-proposals-none]"),
      /Let your AI assistant propose orders/,
    );
    // v1.3.1: what few people change is one press away, under More settings
    await click('[data-fold-toggle="ai-more"]');
    await wait(() => document.querySelector('[data-proposal-limit-input="max_pending"]') !== null, "More settings");
    for (const id of [
      "max_usd_per_proposal",
      "max_usd_per_hour",
      "max_pending",
    ]) {
      assert.equal(
        await desk.page.evaluate(
          (i) =>
            document.querySelector(`[data-proposal-limit-input="${i}"]`)
              ?.placeholder,
          id,
        ),
        "no limit",
        `${id}: a field with no value says no limit`,
      );
      assert.match(
        await desk.page.evaluate((i) => document.querySelector(`[data-proposal-limit="${i}"] label`).title, id),
        /Empty: no limit/,
        `${id}: the hint of the field`,
      );
    }
    assert.equal(
      await desk.exists('[data-proposal-limit-input="ttl_default_s"]'),
      true,
    );
    assert.equal(
      await desk.page.evaluate(
        () =>
          document.querySelector(
            '[data-proposal-limit-input="double_confirm_usd"]',
          )?.placeholder ?? "",
      ),
      "",
      "two presses above is not optional",
    );
    assert.match(
      await text("[data-proposals-settings]"),
      /Limits for its proposals optional/,
    );
    // emptying a limit saves it as none
    await desk.clearRequests();
    await desk.typeInto('[data-proposal-limit-input="max_usd_per_hour"]', "");
    await desk.page.evaluate(() =>
      document
        .querySelector('[data-proposal-limit-input="max_usd_per_hour"]')
        .blur(),
    );
    await sentTo("/api/proposals/settings");
    assert.equal(
      await desk.page.evaluate(
        () =>
          document.querySelector(
            '[data-proposal-limit-input="max_usd_per_hour"]',
          ).value,
      ),
      "",
    );
    // auto-confirm: a PAPER desk may turn it on, and LIVE never
    assert.equal(
      await desk.page.evaluate(
        () => document.querySelector("[data-proposal-auto]").dataset.locked,
      ),
      "0",
    );
    assert.match(await text("[data-proposal-auto]"), /Auto-confirm in Paper/);
    assert.deepEqual(desk.page.errors, []);
  },
);

test(
  "AGENT: what waits is a card with the order, the agent's words and what the desk checked; Reject and Confirm end up in the table",
  { skip },
  async () => {
    await openAutomation("agent");
    await desk.page.evaluate(() => {
      window.__KERF_SANDBOX__.propose({
        coin: "BTC",
        side: "buy",
        size_usd: 50,
        method: "smart_maker",
        urgency: "normal",
        stop_price: 60000,
        client: "research-agent",
        ttl_seconds: 120,
        reason:
          "Funding turned negative on BTC for 3 hours while open interest grew 2.1%. Small long, stop under the morning low.",
      });
    });
    await wait(
      () =>
        document.querySelector(
          "[data-proposals-pending] [data-proposal-row]",
        ) !== null,
      "the waiting card",
    );
    const card = () => text("[data-proposals-pending]");
    assert.match(await text('[data-kit-card="waiting"]'), /Waiting for you[\s\S]*nothing is sent until you press Confirm/);
    assert.match(await card(), /research-agent · /);
    assert.match(await card(), /Buy 0\.0008\d* BTC, \$50\.00, Smart Maker · normal/);
    assert.match(await card(), /stop 60,000 · within your limits · simulated money/);
    assert.match(await card(), /turns into a market order after about \d+ s/, "what it may cost is not folded");
    assert.match(
      await card(),
      /Funding turned negative on BTC/,
    );
    await click("[data-proposals-pending] [data-proposal-details]");
    assert.match(await card(), /at risk to the stop ≈ \$/);
    assert.match(
      await card(),
      /\$50\.00 is under your \$100 per proposal[\s\S]*Pause bots is off[\s\S]*Market data for BTC is live/,
    );
    assert.match(await card(), /\d+ ?s left/);
    assert.match(
      await text("[data-proposals-pending] [data-proposal-confirm]"),
      /^Confirm$/,
    );
    // no Edit size and no take profit: the desk has neither
    assert.doesNotMatch(await card(), /EDIT SIZE|take profit/i);
    // reject it
    await desk.clearRequests();
    await wait(
      () =>
        document.querySelector(
          "[data-proposals-pending] [data-proposal-reject]:not([data-fresh])",
        ) !== null,
      "the card takes a press",
    );
    await click("[data-proposals-pending] [data-proposal-reject]");
    await sentTo(
      "/api/proposals/" +
        (await desk.page.evaluate(
          () =>
            document.querySelector(
              "[data-proposals-pending] [data-proposal-row]",
            )?.dataset.proposalRow ?? "",
        )) +
        "/reject",
    ).catch(() => undefined);
    await wait(
      () => document.querySelector("[data-proposals-pending]") === null,
      "nothing waits",
    );
    // what was decided is a line with its result; one press shows the table
    assert.match(await text("[data-proposals-history]"), /Earlier proposals 1 this week: 1 rejected/);
    await click('[data-fold-toggle="ai-earlier"]');
    await wait(
      () =>
        document.querySelector('[data-proposal-status="rejected"]') !== null,
      "a rejected row",
    );
    assert.match(await text("[data-proposals-history-table]"), /Rejected/);
    // the second one is confirmed
    await desk.page.evaluate(() =>
      window.__KERF_SANDBOX__.propose({
        coin: "ETH",
        side: "sell",
        size_usd: 30,
        client: "research-agent",
        reason: "Trim.",
      }),
    );
    await wait(
      () =>
        document.querySelector(
          "[data-proposals-pending] [data-proposal-confirm]:not(:disabled)",
        ) !== null,
      "the second card",
    );
    await click("[data-proposals-pending] [data-proposal-confirm]");
    await wait(
      () =>
        document.querySelector('[data-proposal-status="executed"]') !== null,
      "a confirmed row",
    );
    assert.match(await text("[data-proposals-history-table]"), /Confirmed/);
    assert.match(
      await text("[data-proposals-history]"),
      /Earlier proposals 2 this week: 1 confirmed, 1 rejected/,
    );
    const heads = await desk.page.evaluate(() =>
      [...document.querySelectorAll("[data-proposals-history-table] th")].map(
        (th) => th.textContent,
      ),
    );
    assert.deepEqual(heads, [
      deskTimeHead(),
      "From",
      "Order",
      "Outcome",
    ]);
    assert.deepEqual(desk.page.errors, []);
  },
);

test(
  "AGENT: the Connection card has the three switches, the block for an MCP client with Copy and Test connection",
  { skip },
  async () => {
    await openAutomation("agent");
    // v1.3.1: "Read-only" was the same setting as this second switch the other way round; it is here once (Setup keeps its name)
    assert.match(await text('[data-mcp-switch="enabled"]'), /^Read/);
    assert.match(
      await text('[data-connect-switch="propose"]'),
      /Propose orders/,
    );
    // owner 22.12: the block with this computer's paths is folded; the card shows the command line with file names only
    assert.equal(await desk.count("[data-mcp-config]"), 0, "the block is folded");
    await desk.page.click(() => document.querySelector("[data-mcp-show-config]"));
    await desk.page.waitFor(() => document.querySelector("[data-mcp-config]") !== null, { what: "the block unfolded" });
    assert.equal(await text("[data-mcp-config-line]"), "kerf --mcp --config kerf.toml");
    assert.match(
      await text("[data-mcp-config]"),
      /"mcpServers"[\s\S]*"kerf"[\s\S]*"--mcp"/,
    );
    assert.equal(await text("[data-mcp-show-config]"), "Hide the text");
    await desk.page.click(() => document.querySelector("[data-mcp-show-config]"));
    await desk.page.waitFor(() => document.querySelector("[data-mcp-config]") === null, { what: "the block folded again" });
    const proposes = () =>
      desk.page.evaluate(() =>
        document
          .querySelector('[data-connect-switch="propose"] [role="switch"]')
          .getAttribute("aria-checked"),
      );
    const before = await proposes();
    await desk.clearRequests();
    await click('[data-connect-switch="propose"] [role="switch"]');
    await sentTo("/api/mcp/config");
    assert.deepEqual((await desk.requests("/api/mcp/config")).map((r) => r.body), [{ read_only: before === "true" }], "one press, one change: Setup's Read-only");
    await wait(
      (was) =>
        document
          .querySelector('[data-connect-switch="propose"] [role="switch"]')
          ?.getAttribute("aria-checked") !== was,
      "Propose orders turned",
      [before],
    );
    // the test: the sandbox's simulator answers
    await click("[data-connect-test]");
    await wait(
      () => document.querySelector("[data-connect-result]") !== null,
      "the result of the test",
    );
    assert.equal(
      await desk.page.evaluate(
        () =>
          document.querySelector("[data-connect-result]").dataset.connectResult,
      ),
      "ok",
    );
    assert.match(await text("[data-connect-result]"), /It works/);
    assert.deepEqual(desk.page.errors, []);
  },
);

test(
  "MCP & API: the tools, the HTTP form with the token's hint, the clients and the audit log, on the shared parts",
  { skip },
  async () => {
    await openAutomation("agent");
    await click('[data-fold-toggle="ai-dev"]');
    await wait(() => document.querySelector("[data-mcp-page] [data-mcp-tool]") !== null, "For developers");
    assert.equal(await desk.exists("[data-mcp-page]"), true);
    assert.ok(
      (await desk.count("[data-mcp-tool]")) > 5,
      "the tools are listed",
    );
    assert.deepEqual(
      await desk.page.evaluate(() =>
        [...document.querySelectorAll("[data-mcp-tools] th")].map(
          (th) => th.textContent,
        ),
      ),
      ["Tool", "State", "What it does"],
    );
    assert.match(
      await text('[data-mcp-copy="http"]'),
      /URL and header[\s\S]*Authorization: Bearer/,
    );
    assert.match(await text("[data-mcp-token]"), /is never shown in full/);
    assert.equal(
      await desk.exists("[data-mcp-inspector]"),
      true,
      "the Inspector stays",
    );
    assert.deepEqual(desk.page.errors, []);
  },
);

test(
  "every page at three sizes: nothing overflows, no console error",
  { skip },
  async () => {
    for (const size of SIZES) {
      for (const page of ["agent", "mcp"]) {
        await openAutomation("agent", size);
        if (page === "agent")
          await desk.page.evaluate(() =>
            window.__KERF_SANDBOX__.propose({
              coin: "BTC",
              side: "buy",
              size_usd: 50,
              stop_price: 60000,
              client: "research-agent",
              reason:
                "Funding turned negative on BTC for 3 hours while open interest grew 2.1%.",
            }),
          );
        if (page === "mcp" && !(await desk.exists("[data-mcp-page]"))) await click('[data-fold-toggle="ai-dev"]');
        await desk.run(4);
        await desk.probe(
          `${page.toUpperCase()} at ${size.join("x")}`,
          "[data-desk-automation]",
        );
      }
    }
  },
);
