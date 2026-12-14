"""Webhook notifications for deal and milestone state changes.

Each event is POSTed as JSON to every configured URL:

    {"event": "deal.state_changed", "deal_id": 3,
     "previous_state": "OPEN", "state": "DELIVERED", ...}

Headers: ``X-Agent-Escrow-Event`` always; ``X-Agent-Escrow-Signature``
(``sha256=<hmac>`` over the raw body) when WEBHOOK_SECRET is set, so
receivers can verify the sender. Delivery is best-effort with one
retry and never blocks polling.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import queue
import threading
import urllib.error
import urllib.request


class WebhookNotifier:
    def __init__(self, urls, secret: str = "", timeout: float = 10.0):
        self.urls = list(urls or [])
        self.secret = secret
        self.timeout = timeout
        self._queue: queue.Queue = queue.Queue()
        self._thread = None
        self.delivered = 0
        self.failed = 0

    def start(self) -> None:
        if not self.urls or self._thread is not None:
            return
        self._thread = threading.Thread(
            target=self._run, name="webhook-notifier", daemon=True
        )
        self._thread.start()

    def publish(self, events) -> None:
        if not self.urls:
            return
        for event in events:
            self._queue.put(event)

    def _run(self) -> None:
        while True:
            event = self._queue.get()
            try:
                for url in self.urls:
                    if self._deliver(url, event):
                        self.delivered += 1
                    else:
                        self.failed += 1
            finally:
                self._queue.task_done()

    def _deliver(self, url: str, event: dict) -> bool:
        body = json.dumps(event).encode("utf-8")
        headers = {
            "Content-Type": "application/json",
            "X-Agent-Escrow-Event": str(event.get("event", "")),
        }
        if self.secret:
            signature = hmac.new(
                self.secret.encode("utf-8"), body, hashlib.sha256
            ).hexdigest()
            headers["X-Agent-Escrow-Signature"] = "sha256=" + signature
        for _attempt in range(2):
            request = urllib.request.Request(
                url, data=body, headers=headers, method="POST"
            )
            try:
                with urllib.request.urlopen(request, timeout=self.timeout) as response:
                    if 200 <= response.status < 300:
                        return True
            except (urllib.error.URLError, TimeoutError):
                continue
        return False
