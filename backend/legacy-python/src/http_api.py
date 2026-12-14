"""REST API over the deal index.

    GET  /api/health          service and polling status
    GET  /api/stats           contract stats plus index summary
    GET  /api/deals           list deals (?state=&buyer=&seller=&limit=&offset=)
    GET  /api/deals/<id>      one deal
    GET  /api/open-deals      listings waiting for a seller
    GET  /api/activity        recent on-chain activity from the contract
    GET  /api/events          state-change events seen by this indexer
    POST /api/refresh         poll now (X-API-Key required if ADMIN_TOKEN set)
"""

from __future__ import annotations

import json
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse


def _int_param(query: dict, name: str, default: int, maximum: int) -> int:
    try:
        value = int(query.get(name, [default])[0])
    except (TypeError, ValueError):
        return default
    return max(0, min(maximum, value))


def make_handler(config, store, indexer):
    class Handler(BaseHTTPRequestHandler):
        server_version = "AgentEscrowBackend/1.0"

        def log_message(self, format, *args):  # keep stdout readable
            pass

        def _send_json(self, status: int, payload) -> None:
            body = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, X-API-Key")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.end_headers()
            self.wfile.write(body)

        def do_OPTIONS(self):
            self._send_json(204, {})

        def do_GET(self):
            parsed = urlparse(self.path)
            path = parsed.path.rstrip("/") or "/"
            query = parse_qs(parsed.query)
            if path == "/api/health":
                self._health()
            elif path == "/api/stats":
                self._send_json(200, store.summary())
            elif path == "/api/deals":
                limit = _int_param(query, "limit", 50, 500) or 50
                offset = _int_param(query, "offset", 0, 100000)
                deals, total = store.list_deals(
                    state=query.get("state", [None])[0],
                    buyer=query.get("buyer", [None])[0],
                    seller=query.get("seller", [None])[0],
                    limit=limit,
                    offset=offset,
                )
                self._send_json(
                    200,
                    {"deals": deals, "total": total, "limit": limit, "offset": offset},
                )
            elif path.startswith("/api/deals/"):
                self._one_deal(path.rsplit("/", 1)[-1])
            elif path == "/api/open-deals":
                limit = _int_param(query, "limit", 50, 500) or 50
                deals = store.open_deals(limit=limit)
                self._send_json(200, {"deals": deals, "total": len(deals)})
            elif path == "/api/activity":
                limit = _int_param(query, "limit", 50, 500) or 50
                with store.lock:
                    activity = list(store.activity[:limit])
                self._send_json(200, {"activity": activity, "total": len(activity)})
            elif path == "/api/events":
                limit = _int_param(query, "limit", 100, 500) or 100
                with store.lock:
                    events = list(reversed(store.events[-limit:]))
                self._send_json(200, {"events": events, "total": len(events)})
            elif path == "/":
                self._send_json(
                    200,
                    {
                        "service": "agent-escrow-backend",
                        "endpoints": [
                            "/api/health",
                            "/api/stats",
                            "/api/deals",
                            "/api/deals/<id>",
                            "/api/open-deals",
                            "/api/activity",
                            "/api/events",
                            "POST /api/refresh",
                        ],
                    },
                )
            else:
                self._send_json(404, {"error": "not found", "path": path})

        def do_POST(self):
            path = urlparse(self.path).path.rstrip("/") or "/"
            if path != "/api/refresh":
                self._send_json(404, {"error": "not found", "path": path})
                return
            if config.admin_token:
                if self.headers.get("X-API-Key") != config.admin_token:
                    self._send_json(401, {"error": "missing or wrong X-API-Key"})
                    return
            try:
                events = indexer.poll_once()
            except Exception as exc:  # RPC failure is reported, not hidden
                self._send_json(502, {"error": str(exc), "last_error": store.last_error})
                return
            self._send_json(
                200,
                {
                    "refreshed": True,
                    "events": events,
                    "indexed_deals": len(store.deals),
                    "last_poll_at": store.last_poll_at,
                },
            )

        def _health(self):
            degraded = store.last_error is not None or store.last_poll_at is None
            self._send_json(
                200,
                {
                    "status": "degraded" if degraded else "ok",
                    "mock": config.mock,
                    "contract_address": config.contract_address,
                    "chain_id": config.chain_id,
                    "observed_chain_id": store.observed_chain_id,
                    "rpc_url": config.rpc_url,
                    "indexed_deals": len(store.deals),
                    "poll_count": store.poll_count,
                    "last_poll_at": store.last_poll_at,
                    "last_error": store.last_error,
                    "uptime_seconds": round(time.time() - store.started_at, 1),
                },
            )

        def _one_deal(self, raw_id: str):
            try:
                deal_id = int(raw_id)
            except ValueError:
                self._send_json(400, {"error": "deal id must be an integer"})
                return
            deal = store.get_deal(deal_id)
            if deal is None:
                self._send_json(404, {"error": "deal not indexed", "deal_id": deal_id})
                return
            self._send_json(200, deal)

    return Handler


def serve(config, store, indexer) -> ThreadingHTTPServer:
    handler = make_handler(config, store, indexer)
    return ThreadingHTTPServer((config.host, config.port), handler)
