"""Enters at once, leaves after about a minute, with its stop on the exchange: the shortest life of a Freqtrade trade."""
import logging
import os
from datetime import timedelta

from freqtrade.strategy import IStrategy


class KerfSmoke(IStrategy):
    INTERFACE_VERSION = 3
    timeframe = "1m"
    can_short = False
    # REPLAY: how much history the strategy needs before its first signal (the matrix sets it)
    startup_candle_count = int(os.environ.get("KERF_STARTUP_CANDLES", "1"))
    minimal_roi = {"0": 10}
    stoploss = -0.05
    order_types = {"entry": "limit", "exit": "limit", "emergency_exit": "market", "force_exit": "market",
                   "stoploss": "limit", "stoploss_on_exchange": True, "stoploss_on_exchange_interval": 60}

    def populate_indicators(self, dataframe, metadata):
        logging.getLogger(__name__).info("KERF-CANDLES %d", len(dataframe))
        return dataframe

    def populate_entry_trend(self, dataframe, metadata):
        dataframe["enter_long"] = 1
        return dataframe

    def populate_exit_trend(self, dataframe, metadata):
        dataframe["exit_long"] = 0
        return dataframe

    def custom_exit(self, pair, trade, current_time, current_rate, current_profit, **kwargs):
        if current_time - trade.open_date_utc > timedelta(seconds=50):
            return "smoke"
        return None

    def leverage(self, pair, current_time, current_rate, proposed_leverage, max_leverage, entry_tag, side, **kwargs):
        return float(os.environ.get("KERF_LEVERAGE", "2"))
