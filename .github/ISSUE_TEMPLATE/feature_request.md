---
name: Feature request
about: A change to what KERF does
labels: enhancement
---

## The problem

What you are trying to do, on which market type (validator perp, HIP-3, spot), and what stops you
today.

## The change

What KERF should do instead. Say which part it touches: an engine, the desk UI, the automation
API (`/api/ext/v1`), the command line.

## What it must not break

KERF talks to the two Hyperliquid API hosts only, signs with a trade-only agent key and sends
every order through the certified fee path. A request that needs another host, the main key or
another fee path will be declined; say so here if yours comes close.

## Alternatives

What you do now, or other ways to get the same result.
