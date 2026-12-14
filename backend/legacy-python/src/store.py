"""In-memory index of deals, stats and activity, with change events.

The contract is the source of truth; this store is a rebuildable cache
that makes listing, filtering and notifications cheap. When a state
file is configured the snapshot is persisted as JSON so restarts do
not re-notify old deals.
"""

from __future__ import annotations

import json
import os
import threading
import time

MAX_EVENTS = 500


def deal_id_of(deal: dict):
    for key in ("deal_id", "id"):
        value = deal.get(key)
        if value is not None:
            try:
                return int(value)
            except (TypeError, ValueError):
                return None
    return None


def _milestone_states(deal: dict) -> list:
    milestones = deal.get("milestones")
    if not isinstance(milestones, list):
        return []
    return [
        str(m.get("state") or m.get("status") or "").upper()
        if isinstance(m, dict)
        else ""
        for m in milestones
    ]


class DealStore:
    def __init__(self, state_file: str = ""):
        self.state_file = state_file
        self.lock = threading.RLock()
        self.deals: dict = {}
        self.stats: dict = {}
        self.activity: list = []
        self.events: list = []
        self.last_poll_at = None
        self.last_error = None
        self.poll_count = 0
        self.observed_chain_id = None
        self.started_at = time.time()
        if state_file:
            self._load()

    # ---------------------------------------------------------- persistence
    def _load(self) -> None:
        try:
            with open(self.state_file, "r", encoding="utf-8") as handle:
                snapshot = json.load(handle)
        except (OSError, ValueError):
            return
        for deal in snapshot.get("deals", []):
            deal_id = deal_id_of(deal)
            if deal_id is not None:
                self.deals[deal_id] = deal
        self.stats = snapshot.get("stats", {})
        self.activity = snapshot.get("activity", [])
        self.events = snapshot.get("events", [])[-MAX_EVENTS:]

    def _save_locked(self) -> None:
        if not self.state_file:
            return
        snapshot = {
            "deals": [self.deals[key] for key in sorted(self.deals)],
            "stats": self.stats,
            "activity": self.activity,
            "events": self.events[-MAX_EVENTS:],
        }
        directory = os.path.dirname(os.path.abspath(self.state_file))
        os.makedirs(directory, exist_ok=True)
        tmp_path = self.state_file + ".tmp"
        with open(tmp_path, "w", encoding="utf-8") as handle:
            json.dump(snapshot, handle)
        os.replace(tmp_path, self.state_file)

    # ---------------------------------------------------------- updates
    def apply_snapshot(self, deals: list, stats: dict, activity: list) -> list:
        """Replace the index with a fresh snapshot; return new events."""
        now = time.time()
        events = []
        with self.lock:
            seen = set()
            for deal in deals:
                if not isinstance(deal, dict):
                    continue
                deal_id = deal_id_of(deal)
                if deal_id is None:
                    continue
                seen.add(deal_id)
                previous = self.deals.get(deal_id)
                state = str(deal.get("state") or deal.get("status") or "").upper()
                if previous is None:
                    events.append(
                        self._event("deal.created", deal_id, None, state, deal, now)
                    )
                else:
                    previous_state = str(
                        previous.get("state") or previous.get("status") or ""
                    ).upper()
                    if previous_state != state:
                        events.append(
                            self._event(
                                "deal.state_changed",
                                deal_id,
                                previous_state,
                                state,
                                deal,
                                now,
                            )
                        )
                    before = _milestone_states(previous)
                    after = _milestone_states(deal)
                    for index, (old, new) in enumerate(zip(before, after)):
                        if old != new:
                            event = self._event(
                                "milestone.state_changed",
                                deal_id,
                                old,
                                new,
                                deal,
                                now,
                            )
                            event["milestone_index"] = index
                            events.append(event)
                self.deals[deal_id] = deal
            # Deals never disappear on-chain; keep any the page window
            # missed rather than flapping them in and out of the index.
            self.stats = stats or {}
            self.activity = activity or []
            self.last_poll_at = now
            self.last_error = None
            self.poll_count += 1
            self.events.extend(events)
            self.events = self.events[-MAX_EVENTS:]
            self._save_locked()
        return events

    @staticmethod
    def _event(kind, deal_id, previous_state, state, deal, now) -> dict:
        return {
            "event": kind,
            "deal_id": deal_id,
            "previous_state": previous_state,
            "state": state,
            "buyer": deal.get("buyer"),
            "seller": deal.get("seller"),
            "title": deal.get("title"),
            "amount_wei": str(deal.get("amount_wei") or deal.get("amount") or "0"),
            "timestamp": now,
        }

    def record_error(self, message: str) -> None:
        with self.lock:
            self.last_error = message
            self.poll_count += 1

    # ---------------------------------------------------------- queries
    def list_deals(self, state=None, buyer=None, seller=None, limit=50, offset=0):
        with self.lock:
            deals = [self.deals[key] for key in sorted(self.deals, reverse=True)]
        if state:
            wanted = state.upper()
            deals = [
                d
                for d in deals
                if str(d.get("state") or d.get("status") or "").upper() == wanted
            ]
        if buyer:
            deals = [d for d in deals if str(d.get("buyer", "")).lower() == buyer.lower()]
        if seller:
            deals = [
                d for d in deals if str(d.get("seller", "")).lower() == seller.lower()
            ]
        total = len(deals)
        return deals[offset:offset + limit], total

    def get_deal(self, deal_id: int):
        with self.lock:
            return self.deals.get(deal_id)

    def open_deals(self, limit=50):
        deals, _ = self.list_deals(state="LISTED", limit=limit)
        return deals

    def summary(self) -> dict:
        with self.lock:
            by_state: dict = {}
            for deal in self.deals.values():
                state = str(deal.get("state") or deal.get("status") or "UNKNOWN").upper()
                by_state[state] = by_state.get(state, 0) + 1
            return {
                "contract_stats": self.stats,
                "indexed_deals": len(self.deals),
                "deals_by_state": by_state,
                "last_poll_at": self.last_poll_at,
                "last_error": self.last_error,
            }
