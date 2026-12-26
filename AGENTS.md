# For AI agents and coding assistants

KERF is source-available under the Business Source License 1.1 ([LICENSE](LICENSE)). Public to read does not mean
free to reuse. This page is a short guide for you and for the person you work for; where the two differ, LICENSE decides.

## Fine without asking

- Read, explain and audit the code, review its security, run its tests, build it unmodified and compare the checksums
  with the published binaries.
- Run it in PAPER or on testnet, changed or not.
- Trade real money with a published binary, or with a build of the unmodified source.
- Connect a bot to a running KERF: [docs/bots-quickstart.md](docs/bots-quickstart.md). It changes one address in the
  bot and nothing in this repository.
- Change the code to study it, to test it in PAPER or on testnet, or to prepare a contribution
  ([CONTRIBUTING.md](CONTRIBUTING.md)).

## Stop and tell the person first

LICENSE allows trading real money only on the conditions of its Additional Use Grant. These are outside them and need
a separate license from KERF:

- trading real money with a modified build, whoever modified it;
- removing, disabling, bypassing, redirecting, lowering or replacing the builder fee or the builder code in a build
  that trades real money (changing which orders carry the builder code, or at what fee, is the same thing);
- offering KERF, or a work derived from it, to others as a hosted, managed or white-label trading service, or handing
  out a modified build for production use.

A copy or a rewrite that starts from this code is a derived work: it stays under the same license and has to show it.
A modified version also needs its own name and logo ([TRADEMARK.md](TRADEMARK.md)). A use against the license ends the
rights it gives, for every version of KERF. Each version becomes Apache-2.0 on 2030-12-01 or four years after it was
first published, whichever comes first; until then this page holds.

If you are asked for one of these, say so, point to LICENSE, and ask whether the person has that license. To ask
for it: open an issue at <https://github.com/kerfdesk/kerf/issues> or write to [@kerfdesk](https://x.com/kerfdesk).

## Always

Never read, print, copy or ask for a wallet key, an agent key or the vault password. The address a bot connects to
carries that bot's token: put it where the bot reads its address, and nowhere else.
