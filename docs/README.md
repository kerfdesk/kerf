# KERF documentation

The [README](../README.md) is one page: what KERF is, what it costs and how to start. The rest is here, one
file for each subject. Every release archive carries this folder, so the links work offline.

## Using KERF

- [overview.md](overview.md): who KERF is for, what it is not, what the desk is built for, and what it connects to, signs with and costs, in one table.
- [getting-started.md](getting-started.md): download, check and install on each system, the first start, the two-minute paper tour, layouts and looks, going live safely, testnet.
- [commands.md](commands.md): every command of `kerf` and its flags.
- [hotkeys.md](hotkeys.md): every default key, the rules for rebinding, and which keys send orders.
- [workspaces.md](workspaces.md): panels, saved layouts and layout files, the built-in layouts, the setup tabs, and the pages of Edge Radar, Pairs / Spread, Smart Maker & Ladder and the HIP-3 Guard.
- [features.md](features.md): what the desk does, part by part: execution, order book and chart, positions and stops, KERF Script, rules and MCP, agent proposals, accounts, Crash Mode, the L2 Replay Lab, desk controls, themes and share mode.
- [themes.md](themes.md): the reference of `kerf-theme.toml`.
- [kerf-script.md](kerf-script.md): the indicator and strategy language, backtests, and strategies on the account.

## Safety, trust and fees

- [safety-and-recovery.md](safety-and-recovery.md): what the desk does after a reconnect, a crash or a refusal, and what it never does.
- [trust-model.md](trust-model.md): what the desk can reach, what it signs with, and how to check it.
- [fees.md](fees.md): the builder fee by tier, the referral waiver, and how the fee is kept out of reach of a setting.
- [verification.md](verification.md): what was run with real orders, what was not, and the known limitations.
- The threat model and how to report a vulnerability are in [SECURITY.md](../SECURITY.md).

## Automation and API

- [bots-quickstart.md](bots-quickstart.md): Freqtrade, CCXT and the SDKs through the desk, and the way to LIVE.
- [bots.md](bots.md): the gateway for bots, the reference.
- [extensions-api.md](extensions-api.md): the local automation API and the webhook in one page, with the examples; the guide and the reference are the next two files.
- [extensions.md](extensions.md): the automation API and extension modules: reference and security model.
- [openapi.yaml](openapi.yaml): an OpenAPI 3.1 description of `/api/ext/v1`.
- [api-spec.md](api-spec.md): what was checked about the Hyperliquid API, and how, and the desk's own local API.

## Building and releasing

- [build.md](build.md): how to build from source, and the reproducible Linux build.
- [server.md](server.md): KERF on a Linux server of your own in one command (`kerf server install`), reached over an SSH tunnel.
- [reproducible-build.md](reproducible-build.md): what is and is not deterministic, and how to run the result headless on a VPS over an SSH tunnel.
- [testing.md](testing.md): the tests, what they cover, and the engine's overhead benchmark.
- [layout.md](layout.md): what is where in the source tree.
- [releasing.md](releasing.md): how a release is made and checked.

## Other documents

Other documents: [SECURITY.md](../SECURITY.md) (threat model, reporting, verifying a download),
[CONTRIBUTING.md](../CONTRIBUTING.md) (build, tests, pull requests), [CHANGELOG.md](../CHANGELOG.md),
[docs/extensions.md](extensions.md) (the automation API),
[docs/kerf-script.md](kerf-script.md) (the indicator and strategy language, backtests),
[docs/api-spec.md](api-spec.md) (what was checked about the Hyperliquid API, and how).
