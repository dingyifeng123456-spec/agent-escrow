"""Polls the escrow contract and keeps the local index current."""

from __future__ import annotations

import threading
import time

from .rpc import RpcError
from .store import DealStore


def _as_list(value) -> list:
    if isinstance(value, list):
        return value
    if isinstance(value, dict):
        for key in ("deals", "items", "results", "activity", "events", "data"):
            if isinstance(value.get(key), list):
                return value[key]
    return []


class Indexer:
    """One poll reads stats, every deal page, and recent activity.

    Reads are view calls only. A failed poll keeps the previous
    snapshot and records the error for /api/health instead of serving
    an empty index.
    """

    def __init__(self, client, store: DealStore, notifier=None,
                 page_size: int = 50, max_deals: int = 1000,
                 activity_limit: int = 50):
        self.client = client
        self.store = store
        self.notifier = notifier
        self.page_size = page_size
        self.max_deals = max_deals
        self.activity_limit = activity_limit
        self._stop = threading.Event()
        self._thread = None
        self._poll_lock = threading.Lock()

    def poll_once(self) -> list:
        """Run one poll; returns the change events it produced."""
        with self._poll_lock:
            try:
                stats = self.client.read_contract("get_stats")
                if not isinstance(stats, dict):
                    stats = {"raw": stats}
                deals = []
                offset = 0
                while len(deals) < self.max_deals:
                    page = _as_list(
                        self.client.read_contract(
                            "get_deals", [offset, self.page_size]
                        )
                    )
                    deals.extend(page)
                    if len(page) < self.page_size:
                        break
                    offset += self.page_size
                activity = _as_list(
                    self.client.read_contract("get_activity", [self.activity_limit])
                )
            except (RpcError, ValueError) as exc:
                self.store.record_error(str(exc))
                raise
            events = self.store.apply_snapshot(deals, stats, activity)
            if self.notifier is not None and events:
                # The first snapshot after a cold start describes deals
                # that already existed; still notify, receivers can
                # dedupe on deal_id + state. A state file avoids this.
                self.notifier.publish(events)
            return events

    def check_chain(self) -> None:
        try:
            self.store.observed_chain_id = self.client.chain_id()
        except (RpcError, ValueError, AttributeError):
            self.store.observed_chain_id = None

    def start(self, interval_seconds: int) -> None:
        if self._thread is not None:
            return
        self.check_chain()

        def run():
            while not self._stop.is_set():
                try:
                    self.poll_once()
                except (RpcError, ValueError):
                    pass  # recorded in the store; health reports it
                self._stop.wait(interval_seconds)

        self._thread = threading.Thread(target=run, name="indexer", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()


MOCK_DEALS = [
    {
        "deal_id": 0,
        "buyer": "0x1111111111111111111111111111111111111111",
        "seller": "0x2222222222222222222222222222222222222222",
        "title": "Mock milestone deal",
        "criteria": "Sample data served in mock mode only.",
        "amount_wei": "1000000000000000000",
        "state": "OPEN",
        "milestones": [
            {
                "title": "Draft",
                "criteria": "Draft page is public.",
                "amount_wei": "500000000000000000",
                "state": "RELEASED",
            },
            {
                "title": "Final",
                "criteria": "Final page is public.",
                "amount_wei": "500000000000000000",
                "state": "OPEN",
            },
        ],
    },
    {
        "deal_id": 1,
        "buyer": "0x1111111111111111111111111111111111111111",
        "seller": "0x0000000000000000000000000000000000000000",
        "title": "Mock open listing",
        "criteria": "Sample data served in mock mode only.",
        "amount_wei": "500000000000000000",
        "state": "LISTED",
        "milestones": [],
    },
]


class MockClient:
    """Offline stand-in with the same interface as GenLayerClient.

    Enabled with MOCK=1 for demos and tests; health reports mock mode
    so sample data is never mistaken for chain state.
    """

    def __init__(self, chain_id: int = 61997):
        self._chain_id = chain_id

    def chain_id(self) -> int:
        return self._chain_id

    def read_contract(self, method: str, args=None):
        args = args or []
        if method == "get_stats":
            return {
                "deal_count": len(MOCK_DEALS),
                "total_locked_wei": "1500000000000000000",
                "total_released_wei": "500000000000000000",
                "settled_count": 0,
                "open_count": 1,
                "mock": True,
            }
        if method == "get_deals":
            offset, limit = int(args[0]), int(args[1])
            return MOCK_DEALS[offset:offset + limit]
        if method == "get_open_deals":
            return [d for d in MOCK_DEALS if d["state"] == "LISTED"]
        if method == "get_activity":
            return [
                {
                    "deal_id": 0,
                    "type": "created",
                    "timestamp": int(time.time()),
                    "amount_wei": "1000000000000000000",
                }
            ]
        if method == "get_deal":
            for deal in MOCK_DEALS:
                if deal["deal_id"] == int(args[0]):
                    return deal
            return {}
        raise RpcError(f"mock client does not implement {method}")
