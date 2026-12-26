#!/usr/bin/env python3
"""A market maker that states what it wants: a Smart Maker intent, then reads what happened.

The desk owns the quote, the re-quotes, the nonces and the limits. Run it against PAPER:

    KERF_TRADE_TOKEN=<token of the API> python mm_intents.py
"""
import os
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "extensions"))
import kerf_client as kerf  # noqa: E402

kerf.demo()
